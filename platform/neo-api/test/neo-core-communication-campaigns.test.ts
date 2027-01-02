import "./support/block-network";
import assert from "node:assert/strict";
import { once } from "node:events";
import { setTimeout as delay } from "node:timers/promises";
import test from "node:test";

import { createAppServer } from "../src/entry/dev-server";
import { createUser } from "../src/commerce/commerce";
import { NEO_TRAINING_ACADEMY_EXAMPLE } from "../src/neo-core/application-examples";
import { createNeoApplicationDraft, previewNeoApplicationDefinition, publishNeoApplicationDefinition } from "../src/neo-core/application-lifecycle";
import {
  approveNeoMessageTemplate, bindNeoMessageRecipient, configureNeoMessageChannel, createNeoCampaignMockAdapter, dispatchNeoApplicationMessage,
  enqueueNeoApplicationMessage, inviteNeoMessageRecipient, receiveNeoMessageDeliveryEvent, setNeoMessagePreference,
  type NeoApplicationMessageAdapter,
} from "../src/neo-core/application-messaging";
import {
  approveNeoCommunicationCampaign, createNeoCommunicationCampaign, previewNeoCommunicationCampaign,
  readNeoCommunicationCampaign, sweepNeoCommunicationCampaigns,
} from "../src/neo-core/communication-campaigns";
import { acceptNeoWorkspaceInvitation, createNeoWorkspaceInvitation } from "../src/neo-core/membership";
import { createProgrammeInstance, createProgrammeSubmission, transitionProgrammeInstanceStatus } from "../src/neo-core/programme-runtime";
import { createNeoWorkspace } from "../src/neo-core/workspaces";
import { openDatabase, openTestDatabase, runMigrations, testPostgresDatabaseUrl } from "../src/shared/db";
import { claimNextOutboxCommand, getOutboxCommand, runDurableWorkerOnce } from "../src/shared/durable-queue";

test("campaigns pin a reviewed audience, enforce consent and cost, and recover through the existing outbox", async (t) => {
  const db = openTestDatabase();
  try {
    await runMigrations(db);
    const user = (number: number) => createUser(db, {
      phoneNumber: `+2348016200${String(number).padStart(3, "0")}`, name: `Campaign user ${number}`, roles: ["buyer"],
    });
    const owner = await user(1);
    const reviewer = await user(2);
    const outsider = await user(3);
    const workspace = await createNeoWorkspace(db, { actorUserId: owner.id, name: "Campaign Office", environment: "test" });
    const otherWorkspace = await createNeoWorkspace(db, { actorUserId: outsider.id, name: "Other Campaign Office", environment: "test" });
    const actor = { workspaceId: workspace.id, actorUserId: owner.id };
    const reviewerActor = { ...actor, actorUserId: reviewer.id };
    const draft = await createNeoApplicationDraft(db, { ...actor, key: "outreach", name: "Academy", definition: NEO_TRAINING_ACADEMY_EXAMPLE });
    const definition = { ...actor, definitionId: draft.id };
    const preview = await previewNeoApplicationDefinition(db, definition);
    const published = await publishNeoApplicationDefinition(db, { ...definition, expectedDigest: preview.digestSha256 });
    const instance = await createProgrammeInstance(db, { ...definition, key: "spring", name: "Spring Intake" });
    const programme = { ...actor, instanceId: instance.id };
    await transitionProgrammeInstanceStatus(db, { ...programme, to: "open" });
    const invite = await createNeoWorkspaceInvitation(db, {
      ...actor, invitedPhoneNumber: reviewer.phoneNumber, roleKey: "reviewer",
      scopes: [{ type: "application", ref: draft.id }], expiresAt: new Date(Date.now() + 60_000).toISOString(),
    });
    await acceptNeoWorkspaceInvitation(db, { actorUserId: reviewer.id, token: invite.token });

    const channel = "email" as const;
    const routeKey = "mock_campaign_mail";
    const channelSetup = { ...actor, channel, routeKey, enabled: true, currency: "NGN", estimate: 3, limit: 40 };
    await assert.rejects(configureNeoMessageChannel(db, channelSetup, new Map([[routeKey, { workspaceId: otherWorkspace.id, channel }]])),
      { code: "invalid_input" });
    const routes = new Map([[routeKey, { workspaceId: workspace.id, channel }]]);
    await configureNeoMessageChannel(db, channelSetup, routes);
    const purpose = "academy_news";
    const template = { ...actor, versionId: published.version.id, capabilityKey: "notifications", channel, purpose };
    const templateA = await approveNeoMessageTemplate(db, { ...template, variant: "intro", body: "News from {{programme_name}}." });
    const templateB = await approveNeoMessageTemplate(db, { ...template, variant: "followup", body: "Update from {{programme_name}}." });
    assert.equal(await approveNeoMessageTemplate(db, { ...template, variant: "intro", body: "News from {{programme_name}}." }), templateA);

    async function bind(recipientId: string) {
      const submission = await createProgrammeSubmission(db, { ...programme, kind: "application" });
      await inviteNeoMessageRecipient(db, { ...programme, submissionId: submission.id, recipientUserId: recipientId });
      await bindNeoMessageRecipient(db, { ...programme, submissionId: submission.id, actorUserId: recipientId });
      return submission.id;
    }
    const patientZero = await user(4);
    const historicalSubmission = await bind(patientZero.id);
    const changeConsent = (recipientId: string, consented: boolean, selectedPurpose = purpose) =>
      setNeoMessagePreference(db, { ...actor, actorUserId: recipientId, channel, purpose: selectedPurpose, consented });
    await changeConsent(patientZero.id, true);
    await assert.rejects(enqueueNeoApplicationMessage(db, {
      ...programme, submissionId: historicalSubmission, channel, purpose, capabilityKey: "notifications", occurrenceKey: "variant-bypass",
    }), { code: "blocked" });

    const mock = createNeoCampaignMockAdapter({ workspaceId: workspace.id, channel, maximumCostMinorUnits: 4 });
    const { adapter, receipt, results, sent } = mock;
    const adapters = new Map([[routeKey, adapter]]);
    const workspaces = { workspaceId: workspace.id, channel };
    const foreign = createNeoCampaignMockAdapter({ ...workspaces, workspaceId: otherWorkspace.id, maximumCostMinorUnits: 4 });
    const foreignAdapters = new Map([[routeKey, foreign.adapter]]);
    const sweep = (connection: typeof db, input: Parameters<typeof sweepNeoCommunicationCampaigns>[1]) =>
      sweepNeoCommunicationCampaigns(connection, input, adapters);
    const previewCampaign = (connection: typeof db, ref: Parameters<typeof previewNeoCommunicationCampaign>[1], clock?: () => Date) =>
      previewNeoCommunicationCampaign(connection, ref, clock, adapters);
    const approveCampaign = (connection: typeof db, ref: Parameters<typeof approveNeoCommunicationCampaign>[1], clock?: () => Date) =>
      approveNeoCommunicationCampaign(connection, ref, clock, adapters);
    const receive = (connection: typeof db, event: Parameters<typeof receipt>[0]) =>
      receiveNeoMessageDeliveryEvent(connection, routeKey, receipt(event), adapters);
    const queueAccepted = (providerReference: string, costMinorUnits = 3) =>
      results.push({ status: "accepted", providerReference, costMinorUnits });
    const historicalPurpose = "existing_reminder";
    await approveNeoMessageTemplate(db, { ...template, purpose: historicalPurpose, body: "A previous message." });
    await changeConsent(patientZero.id, true, historicalPurpose);
    await enqueueNeoApplicationMessage(db, {
      ...programme, submissionId: historicalSubmission, channel, purpose: historicalPurpose,
      capabilityKey: "notifications", occurrenceKey: "prior-bounce",
    });
    const work = (connection: typeof db, at: string, configuredAdapters = adapters) => runDurableWorkerOnce(connection, {
      inbox: () => undefined,
      outbox: (command) => dispatchNeoApplicationMessage(connection, command, configuredAdapters, () => new Date(at), undefined, configuredAdapters),
    }, { now: at });
    queueAccepted("synthetic-1");
    await work(db, new Date().toISOString());
    await receive(db, {
      eventId: "prior-bounce", providerReference: "synthetic-1", idempotencyKey: sent[0]!.idempotencyKey, status: "bounced",
    });

    const audience = [];
    for (let index = 5; index < 13; index += 1) {
      const recipient = await user(index);
      const submissionId = await bind(recipient.id);
      audience.push({ recipient, submissionId });
    }
    const [allowedOne, allowedTwo, allowedThree, preQueueOptOut, postQueueOptOut, explicitExclusion, optedOut, wrongPurpose] =
      audience.map(({ recipient }) => recipient).sort((a, b) => a.id.localeCompare(b.id));
    for (const recipient of [allowedOne!, allowedTwo!, allowedThree!, preQueueOptOut!, postQueueOptOut!, explicitExclusion!]) {
      await changeConsent(recipient.id, true);
    }
    await changeConsent(optedOut!.id, false);
    await changeConsent(wrongPurpose!.id, true, "other_news");
    await bind(allowedOne!.id);
    const starts = Date.now() + 60_000;
    const at = (seconds: number) => new Date(starts + seconds * 1000).toISOString();
    const now = (seconds: number) => () => new Date(at(seconds));
    const config = {
      ...programme, channel, purpose, name: "Academy announcement", currency: "NGN", templateIds: [templateA, templateB],
      submissionStatuses: ["draft"], excludedRecipientIds: [explicitExclusion!.id],
      startsAt: at(0), endsAt: at(120), intervalSeconds: 10, recipientLimit: 5, unitCeiling: 4, budget: 20,
    };
    const overBudget = await createNeoCommunicationCampaign(db, { ...config, budget: 19 });
    await assert.rejects(previewCampaign(db, { ...reviewerActor, campaignId: overBudget }), { code: "blocked" });
    const overCapacity = await createNeoCommunicationCampaign(db, { ...config, recipientLimit: 4 });
    await assert.rejects(previewCampaign(db, { ...reviewerActor, campaignId: overCapacity }), { code: "blocked" });
    await assert.rejects(createNeoCommunicationCampaign(db, { ...config, actorUserId: reviewer.id }), { code: "forbidden" });
    const campaignId = await createNeoCommunicationCampaign(db, config);
    const review = { ...reviewerActor, campaignId };
    assert.equal(await sweep(db, { now: at(1) }), 0);
    await assert.rejects(previewCampaign(db, { ...review, actorUserId: outsider.id }), { code: "forbidden" });
    await assert.rejects(readNeoCommunicationCampaign(db, { workspaceId: otherWorkspace.id, actorUserId: outsider.id, campaignId }), { code: "not_found" });

    const first = await previewCampaign(db, review);
    const uncertified = new Map([[routeKey, { ...adapter }]]);
    for (const invalidAdapters of [undefined, foreignAdapters, uncertified]) {
      await assert.rejects(approveNeoCommunicationCampaign(db, { ...review, expectedDigest: first.digest }, undefined, invalidAdapters),
        { code: "blocked", message: /certified mock adapter/ });
    }
    assert.equal(first.recipientCount, 5);
    assert.equal(first.maximumCost, 20);
    await assert.rejects(approveCampaign(db, { ...actor, campaignId, expectedDigest: first.digest }), { code: "blocked" });
    await changeConsent(preQueueOptOut!.id, false);
    await assert.rejects(approveCampaign(db, { ...review, expectedDigest: first.digest }), { code: "conflict" });
    await changeConsent(preQueueOptOut!.id, true);
    await approveCampaign(db, { ...review, expectedDigest: first.digest });
    await approveCampaign(db, { ...review, expectedDigest: first.digest });
    assert.equal(await sweep(db, { now: at(-1) }), 0);

    await changeConsent(preQueueOptOut!.id, false);
    await changeConsent(wrongPurpose!.id, true);
    // Both sweeps must select the same target before either can advance the audience.
    const query = db.query.bind(db);
    let release!: () => void;
    const bothSelected = new Promise<void>((resolve) => { release = resolve; });
    let selected = 0;
    t.mock.method(db, "query", async (sql: string, params?: unknown[]) => {
      const rows = await query(sql, params);
      if (++selected === 2) release();
      await bothSelected;
      return rows;
    }, { times: 2 });
    assert.equal((await Promise.all([
      sweep(db, { now: at(0) }), sweep(db, { now: at(0) }),
    ])).reduce((a, b) => a + b), 1);
    for (let pass = 0; pass < 5; pass += 1) await sweep(db, { now: at(0) });
    const messages = await db.query<{ recipient_user_id: string; outbox_id: string }>(
      `SELECT recipient_user_id, outbox_id FROM neo_application_messages WHERE workspace_id = $1 AND source_id = $2 ORDER BY created_at, id`,
      [workspace.id, campaignId],
    );
    assert.equal(messages.length, 4);
    assert.deepEqual(new Set(messages.map(({ recipient_user_id }) => recipient_user_id)),
      new Set([allowedOne!.id, allowedTwo!.id, allowedThree!.id, postQueueOptOut!.id]));

    await changeConsent(postQueueOptOut!.id, false);
    const { schema } = (await db.queryOne<{ schema: string }>("SELECT current_schema() AS schema"))!;
    const resumed = openDatabase(testPostgresDatabaseUrl(), { schema });
    try {
      queueAccepted("synthetic-2");
      await work(resumed, at(0));
      assert.equal(sent.length, 2);
      // The queued command remains pending without consuming an attempt during a rate-limit deferral.
      const deferred = (await work(resumed, at(0))).outbox;
      assert.equal(sent.length, 2);
      assert.equal(deferred?.status, "pending");
      assert.equal(deferred.attempts, 0);
      assert.equal(deferred.nextAttemptAt, at(10));

      await assert.rejects(receive(resumed, {
        eventId: "wrong-key", providerReference: "synthetic-2", idempotencyKey: sent[0]!.idempotencyKey, status: "delivered",
      }), { code: "not_found" });
      const accepted = await receive(resumed,
        { eventId: "first-delivered", providerReference: "synthetic-2", idempotencyKey: sent[1]!.idempotencyKey, status: "delivered" });
      assert.equal(accepted.duplicate, false);
      assert.equal((await receive(resumed,
        { eventId: "first-delivered", providerReference: "synthetic-2", idempotencyKey: sent[1]!.idempotencyKey, status: "delivered" })).duplicate, true);

      results.push({ status: "reconciling" });
      const unresolved = (await work(resumed, at(10))).outbox;
      assert.equal(sent.length, 3);
      const ambiguous = sent[2]!;
      assert.equal(unresolved?.status, "reconciling");
      await work(resumed, at(10));
      assert.equal(sent.length, 3);
      await receive(resumed, {
        eventId: "reconciling-opt-out", providerReference: "resolved-3", status: "opted_out",
        idempotencyKey: ambiguous.idempotencyKey, costMinorUnits: 1,
      });
      assert.equal((await getOutboxCommand(resumed, unresolved.id)).status, "reconciling");
      await receive(resumed, { eventId: "provider-bounced", providerReference: "resolved-3", idempotencyKey: ambiguous.idempotencyKey, status: "bounced" });
      assert.equal((await getOutboxCommand(resumed, unresolved.id)).status, "dead_letter");
      const expensive = createNeoCampaignMockAdapter({ ...workspaces, maximumCostMinorUnits: 5 });
      const overCeiling = new Map([[routeKey, expensive.adapter]]);
      for (let pass = 0; pass < 4; pass += 1) await work(resumed, at(20), overCeiling);
      assert.equal(sent.length, 3);
      assert.equal(expensive.sent.length, 0);
      const result = await readNeoCommunicationCampaign(resumed, review);
      assert.deepEqual(result.counts, {
        approved: 5, pending: 0, suppressed: 3, delivered: 1, failed: 1, accepted: 0, queued: 0,
        unresolved: 0, opted_out: 3, bounced: 1, provider_opted_out: 1, recorded_cost: 4,
      });
      assert.equal((await sweep(resumed, { now: at(30) })), 0);
      assert.equal(await resumed.queryOne("SELECT campaign_id FROM neo_communication_campaign_targets WHERE campaign_id = $1 AND recipient_user_id = $2",
        [campaignId, ambiguous.recipientUserId]).then((row) => Boolean(row)), true);
      assert.equal(sent.every(({ body }) => /Spring Intake\.$|^A previous message\.$/.test(body)), true);

      const followupId = await createNeoCommunicationCampaign(resumed, config, now(30));
      const followup = { ...reviewerActor, campaignId: followupId };
      const next = await previewCampaign(resumed, followup, now(30));
      assert.equal(next.recipientCount, 3);
      await approveCampaign(resumed, { ...followup, expectedDigest: next.digest }, now(30));
      assert.equal(await sweep(resumed, { now: at(30) }), 1);
      queueAccepted("synthetic-4", 5);
      await work(resumed, at(30));
      assert.equal(sent.length, 4);
      assert.equal(await sweep(resumed, { now: at(40) }), 0);
      assert.equal(await sweep(resumed, { now: at(50) }), 0);
      assert.deepEqual((await readNeoCommunicationCampaign(resumed, followup)).counts, {
        approved: 3, pending: 0, suppressed: 2, delivered: 0, failed: 0, accepted: 1, queued: 0,
        unresolved: 0, opted_out: 0, bounced: 0, provider_opted_out: 0, recorded_cost: 5,
      });
      const optOut = { eventId: "provider-opt-out", providerReference: "synthetic-2", idempotencyKey: sent[1]!.idempotencyKey, status: "opted_out" as const };
      assert.equal((await receive(resumed, optOut)).duplicate, false);
      assert.deepEqual((await readNeoCommunicationCampaign(resumed, review)).counts, {
        approved: 5, pending: 0, suppressed: 3, delivered: 1, failed: 1, accepted: 0, queued: 0,
        unresolved: 0, opted_out: 4, bounced: 1, provider_opted_out: 2, recorded_cost: 4,
      });
      const afterOptOutId = await createNeoCommunicationCampaign(resumed, config, now(60));
      assert.equal((await previewCampaign(resumed, { ...reviewerActor, campaignId: afterOptOutId }, now(60))).recipientCount, 2);
      await changeConsent(sent[1]!.recipientUserId, true);
      assert.equal((await receive(resumed, optOut)).duplicate, true);
      const preference = await resumed.queryOne(
        `SELECT consented FROM neo_application_message_preferences
         WHERE workspace_id = $1 AND recipient_user_id = $2 AND channel = $3 AND purpose = $4`,
        [workspace.id, sent[1]!.recipientUserId, channel, purpose],
      );
      assert.deepEqual(preference, { consented: true });

      const approveNew = async (input: typeof config, clock?: () => Date) => {
        const campaignId = await createNeoCommunicationCampaign(resumed, input, clock);
        const ref = { ...reviewerActor, campaignId };
        const { digest } = await previewCampaign(resumed, ref, clock);
        await approveCampaign(resumed, { ...ref, expectedDigest: digest }, clock);
        return ref;
      };
      const timedDispatch = (
        command: Parameters<typeof dispatchNeoApplicationMessage>[1],
        start: string, shifted: string, shiftPass: number, shiftReading: number,
        afterPass?: (pass: number) => Promise<void>,
      ) => {
        let pass = 0;
        let readings = 0;
        const connection = new Proxy(resumed, {
          get(target, key) {
            if (key === "transaction") {
              return async (action: (tx: typeof resumed) => unknown) => {
                const value = await target.transaction((tx) => {
                  pass += 1;
                  readings = 0;
                  return action(tx);
                });
                await afterPass?.(pass);
                return value;
              };
            }
            const value = Reflect.get(target, key);
            return typeof value === "function" ? value.bind(target) : value;
          },
        });
        const clock = () => new Date(pass > shiftPass || (pass === shiftPass && ++readings >= shiftReading) ? shifted : start);
        return dispatchNeoApplicationMessage(connection, command, adapters, clock, undefined, adapters);
      };
      const expiredConfig = { ...config, startsAt: at(60), endsAt: at(65) };
      const expiredOne = await approveNew(expiredConfig, now(60));
      const expiredTwo = await approveNew(expiredConfig, now(60));
      const survivor = await approveNew({ ...config, startsAt: at(66), endsAt: at(70) }, now(60));
      assert.equal(await sweep(resumed, { now: at(66), limit: 1 }), 1);
      const expiredCounts = await Promise.all([expiredOne, expiredTwo].map((ref) => readNeoCommunicationCampaign(resumed, ref)));
      assert.deepEqual(expiredCounts.map(({ counts }) => counts?.suppressed).sort(), [0, 3]);
      assert.equal((await readNeoCommunicationCampaign(resumed, survivor)).counts?.queued, 1);
      await sweep(resumed, { now: at(70), limit: 3 });
      for (const ref of [expiredOne, expiredTwo]) {
        assert.equal((await readNeoCommunicationCampaign(resumed, ref)).counts?.suppressed, 3);
      }
      assert.deepEqual((await work(resumed, at(70))).outbox?.response, { outcome: "suppressed" });

      await approveNew({ ...config, startsAt: at(71), endsAt: at(73) }, now(71));
      assert.equal(await sweep(resumed, { now: at(71) }), 1);
      const beforeCutoff = sent.length;
      // The clock crosses the cutoff after the final pass reads its dispatch decision time.
      const closing = await runDurableWorkerOnce(resumed, {
        inbox: () => undefined,
        outbox: (command) => timedDispatch(command, at(72), at(73), 2, 4),
      }, { now: at(72) });
      assert.equal(sent.length, beforeCutoff, "no provider call after the final permit crosses the cutoff");
      assert.deepEqual(closing.outbox?.response, { outcome: "suppressed" });

      const retry = await approveNew({ ...config, startsAt: at(75), endsAt: at(600), intervalSeconds: 1 }, now(75));
      assert.equal(await sweep(resumed, { now: at(75) }), 1);
      let attemptAt = at(75);
      const retryStart = sent.length;
      for (let attempt = 1; attempt <= 4; attempt += 1) {
        results.push({ status: "retry" });
        const { outbox } = await work(resumed, attemptAt);
        assert.equal(outbox?.attempts, attempt);
        assert.equal(outbox?.status, attempt < 4 ? "retry" : "dead_letter");
        attemptAt = [outbox!.nextAttemptAt, at(75 + attempt * 5)].sort()[1]!;
      }
      assert.equal(sent.length, retryStart + 4);
      assert.equal(new Set(sent.slice(retryStart).map((entry) => entry.idempotencyKey)).size, 1);
      assert.equal((await readNeoCommunicationCampaign(resumed, retry)).counts?.failed, 1);
      assert.equal((await readNeoCommunicationCampaign(resumed, retry)).counts?.recorded_cost, 0);

      const workerStart = new Date(Date.now() - 1_000).toISOString();
      const workerEnd = new Date(Date.now() + 30_000).toISOString();
      const workerCampaign = await approveNew({ ...config, startsAt: workerStart, endsAt: workerEnd });
      const runtime = {
        APP_ENV: "test", APP_URL: "http://localhost", PROCESS_ROLE: "worker",
        MOCK_WHATSAPP_PROVIDER: true, MOCK_AI_PROVIDER: true, MOCK_PAYMENT_PROVIDER: true, MOCK_LOGISTICS_PROVIDER: true,
        MOCK_IDENTITY_PROVIDER: true, MOCK_UPLOAD_PROVIDER: true, RUN_LIVE_INTEGRATION_TESTS: false,
      } as const;
      const port = Number(process.env.NEO_CAMPAIGN_TEST_PORT ?? 0);
      const runWorker = async (registered: typeof adapters | undefined, done: () => Promise<boolean>) => {
        let cycles = 0;
        const server = createAppServer({ db: resumed, env: runtime, neoCampaignMockAdapters: registered,
          onWorkerStateChange: (running) => { if (!running) cycles += 1; } });
        server.listen(port, "127.0.0.1");
        try {
          await once(server, "listening");
          const deadline = performance.now() + 7_000;
          while (cycles < 1 || !await done()) {
            assert.ok(performance.now() < deadline, "The real worker completed the campaign check.");
            await delay(25);
          }
        } finally {
          await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
        }
      };
      const beforeWorker = sent.length;
      await runWorker(foreignAdapters, async () => true);
      assert.equal((await readNeoCommunicationCampaign(resumed, workerCampaign)).counts?.pending, 3);
      assert.equal(foreign.sent.length, 0);
      queueAccepted("worker-charge");
      await runWorker(adapters, async () => sent.length === beforeWorker + 1);
      assert.equal((await readNeoCommunicationCampaign(resumed, workerCampaign)).counts?.accepted, 1);
      const workerNow = new Date().toISOString();
      assert.equal(await sweep(resumed, { now: workerNow }), 1);
      const waiting = (await work(resumed, new Date().toISOString(), new Map())).outbox;
      assert.equal(waiting?.status, "pending");
      assert.equal(waiting?.attempts, 0);
      assert.equal(sent.length, beforeWorker + 1);
      const optOutCharge = { eventId: "over-ceiling-opt-out", providerReference: "worker-charge", idempotencyKey: sent[beforeWorker]!.idempotencyKey,
        status: "opted_out" as const, costMinorUnits: 5 };
      await assert.rejects(receiveNeoMessageDeliveryEvent(resumed, routeKey, optOutCharge, adapters), { code: "blocked" });
      assert.equal((await receive(resumed, optOutCharge)).duplicate, false);
      assert.equal((await receive(resumed, optOutCharge)).duplicate, true);
      const afterCharge = await readNeoCommunicationCampaign(resumed, workerCampaign);
      assert.equal(afterCharge.counts?.accepted, 1);
      assert.equal(afterCharge.counts?.recorded_cost, 5);
      assert.equal(await sweep(resumed, { now: waiting!.nextAttemptAt }), 0);
      assert.deepEqual((await work(resumed, waiting!.nextAttemptAt)).outbox?.response, { outcome: "suppressed" });
      const blockedSends = await readNeoCommunicationCampaign(resumed, workerCampaign);
      assert.equal(blockedSends.counts?.suppressed, 2);
      assert.equal(sent.length, beforeWorker + 1);

      await t.test("R6: a late permit keeps the full interval from send start", async () => {
        await approveNew({ ...config, startsAt: at(700), endsAt: at(790), intervalSeconds: 1 }, now(700));
        assert.equal(await sweep(resumed, { now: at(700) }), 1);
        assert.equal(await sweep(resumed, { now: at(700) }), 1);
        const sendCount = sent.length;
        const first = await runDurableWorkerOnce(resumed, {
          inbox: () => undefined,
          outbox: (command) => timedDispatch(command, at(700), at(700.9), 2, 4),
        }, { now: at(700) });
        assert.deepEqual(first.outbox?.response, { outcome: "accepted" });
        assert.equal(sent.length, sendCount + 1);
        const early = await work(resumed, at(701));
        assert.equal(sent.length, sendCount + 1, "the second adapter call must wait the full second");
        assert.equal(early.outbox?.nextAttemptAt, at(701.9));
        assert.deepEqual((await work(resumed, at(701.9))).outbox?.response, { outcome: "accepted" });
        assert.equal(sent.length, sendCount + 2);
      });

      for (const { label, pass, reading, closes, providerStarted, start } of [
        { label: "expires in reservation", pass: 1, reading: 4, closes: false, providerStarted: false, start: 800 },
        { label: "expires entering the final pass", pass: 2, reading: 1, closes: false, providerStarted: false, start: 900 },
        { label: "expires during final preparation", pass: 2, reading: 4, closes: false, providerStarted: false, start: 1000 },
        { label: "expires with the campaign window", pass: 2, reading: 4, closes: true, providerStarted: false, start: 1100 },
        { label: "expires after the provider starts", pass: 3, reading: 1, closes: false, providerStarted: true, start: 1200 },
      ]) {
        await t.test(`R7: claim ${label}`, async () => {
          const ref = await approveNew({
            ...config, startsAt: at(start), endsAt: at(start + (closes ? 1 : 90)), intervalSeconds: 1,
          }, now(start));
          assert.equal(await sweep(resumed, { now: at(start) }), 1);
          const claim = await claimNextOutboxCommand(resumed, "short-lease", { now: at(start), leaseMs: 1_000 });
          assert.ok(claim);
          const sendCount = sent.length;
          const expired = await timedDispatch(claim, at(start), at(start + 1), pass, reading);
          const message = await resumed.queryOne(
            "SELECT status, dispatch_token, dispatched_at FROM neo_application_messages WHERE source_id = $1 AND outbox_id = $2",
            [ref.campaignId, claim.id],
          );
          const sendsAfterExpiry = sent.length;
          const reclaimed = await work(resumed, at(start + 2));
          assert.deepEqual(expired.response, { outcome: "claim_expired" });
          assert.equal(sendsAfterExpiry, sendCount + Number(providerStarted));
          assert.equal(reclaimed.outbox?.id, claim.id);
          if (providerStarted) {
            assert.equal(message?.status, "dispatching");
            assert.ok(message.dispatch_token);
            assert.equal(reclaimed.outbox?.status, "reconciling");
            assert.equal(sent.length, sendCount + 1);
          } else {
            assert.deepEqual(message, { status: "queued", dispatch_token: null, dispatched_at: null });
            assert.deepEqual(reclaimed.outbox?.response, { outcome: closes ? "suppressed" : "accepted" });
            assert.equal(sent.length, sendCount + Number(!closes));
          }
        });
      }

      for (const { label, closes, providerStarted, start } of [
        { label: "deferred until the campaign permit", closes: false, providerStarted: false, start: 1300 },
        { label: "suppressed at the campaign cutoff", closes: true, providerStarted: false, start: 1400 },
        { label: "reconciled after the adapter starts", closes: false, providerStarted: true, start: 1500 },
      ]) {
        await t.test(`R7 takeover: ${label}`, async () => {
          await approveNew({
            ...config, startsAt: at(start), endsAt: at(start + (closes ? 1 : 90)), intervalSeconds: 1,
          }, now(start));
          assert.equal(await sweep(resumed, { now: at(start) }), 1);
          const original = await claimNextOutboxCommand(resumed, "first-worker", { now: at(start), leaseMs: 1_000 });
          assert.ok(original);
          const sendsBefore = sent.length;
          const takeoverAt = at(start + 1.25);
          let enterDispatchLock!: () => void;
          const entered = new Promise<void>((resolve) => { enterDispatchLock = resolve; });
          let takeover: ReturnType<typeof runDurableWorkerOnce> | undefined;
          const oldResult = await timedDispatch(original, at(start), takeoverAt, 3, 1, async (pass) => {
            if (pass !== (providerStarted ? 2 : 1)) return;
            assert.equal(sent.length, sendsBefore + Number(providerStarted));
            takeover = runDurableWorkerOnce(db, {
              inbox: () => undefined,
              outbox: async (claimed) => {
                assert.equal(claimed.id, original.id);
                assert.notEqual(claimed.leaseOwner, original.leaseOwner);
                const contender = new Proxy(db, {
                  get(target, key) {
                    if (key === "withAdvisoryLock") return <T>(lock: string, action: () => Promise<T>) => {
                      enterDispatchLock();
                      return target.withAdvisoryLock(lock, action);
                    };
                    const value = Reflect.get(target, key);
                    return typeof value === "function" ? value.bind(target) : value;
                  },
                });
                return dispatchNeoApplicationMessage(contender, claimed, adapters, () => new Date(takeoverAt), undefined, adapters);
              },
            }, { now: takeoverAt, workerId: "second-worker" });
            // On the old source, the contender finishes without taking the dispatch lock.
            await Promise.race([entered, takeover]);
          });
          assert.deepEqual(oldResult.response, { outcome: "claim_expired" });
          assert.ok(takeover);
          const { outbox } = await takeover;
          assert.equal(outbox?.id, original.id);
          const message = () => resumed.queryOne(
            "SELECT status, dispatch_token, dispatched_at FROM neo_application_messages WHERE outbox_id = $1", [original.id],
          );
          if (providerStarted) {
            assert.equal(outbox?.status, "reconciling");
            assert.equal((await message())?.status, "reconciling");
            assert.equal(sent.length, sendsBefore + 1);
          } else if (closes) {
            assert.deepEqual(outbox?.response, { outcome: "suppressed" });
            assert.deepEqual(await message(), { status: "suppressed", dispatch_token: null, dispatched_at: null });
            assert.equal(sent.length, sendsBefore);
          } else {
            assert.equal(outbox?.status, "pending");
            assert.equal(outbox.nextAttemptAt, at(start + 2));
            assert.deepEqual(await message(), { status: "queued", dispatch_token: null, dispatched_at: null });
            assert.equal(sent.length, sendsBefore);
            assert.deepEqual((await work(db, outbox.nextAttemptAt)).outbox?.response, { outcome: "accepted" });
            assert.equal(sent.length, sendsBefore + 1);
          }
        });
      }

    } finally {
      await resumed.close();
    }
  } finally {
    await db.close();
  }
});
