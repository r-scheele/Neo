import "./support/block-network";
import assert from "node:assert/strict";
import { createHmac, randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, readdir, rm, symlink } from "node:fs/promises";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";

import { createUser } from "../src/commerce/commerce";
import { createAppServer } from "../src/entry/dev-server";
import { renderNeoGeneratedPage } from "../src/entry/neo-programme-pages";
import { NEO_FOOTBALL_COMPETITION_EXAMPLE, NEO_TRAINING_ACADEMY_EXAMPLE } from "../src/neo-core/application-examples";
import {
  createNeoApplicationDraft, previewNeoApplicationDefinition, publishNeoApplicationDefinition,
} from "../src/neo-core/application-lifecycle";
import {
  approveNeoMessageTemplate, bindNeoMessageRecipient, configureNeoMessageChannel, dispatchNeoApplicationMessage,
  inviteNeoMessageRecipient, listNeoInAppMessages, setNeoMessagePreference,
} from "../src/neo-core/application-messaging";
import { handoffNeoScheduledMessage, isNeoProgrammeMessageSourceEligible } from "../src/neo-core/programme-message-sources";
import { loadNeoGeneratedPage } from "../src/neo-core/generated-pages";
import { acceptNeoWorkspaceInvitation, createNeoWorkspaceInvitation } from "../src/neo-core/membership";
import {
  createNeoProgrammeSandboxPaystackProvider, exportNeoProgrammePaymentSummary, getNeoProgrammePaymentPlan, programmePaymentSlots,
  receiveNeoProgrammePaymentWebhook, reconcileNeoProgrammeSandboxCheckout, reserveNeoProgrammePayment, startNeoProgrammeSandboxCheckout,
} from "../src/neo-core/programme-payment-intents";
import {
  closeNeoProgrammeFromScheduledAction, createProgrammeInstance, createProgrammeSubmission, recordProgrammePaymentEvent, transitionProgrammeInstanceStatus,
  transitionProgrammeSubmissionStatus, withProgrammePaymentCollectionLock,
} from "../src/neo-core/programme-runtime";
import { buildNeoScheduledOutboxHandler } from "../src/neo-core/scheduled-actions";
import { createNeoWorkspace } from "../src/neo-core/workspaces";
import { recordNeoWorkspaceAuditEvent } from "../src/neo-core/workspace-audit";
import { openDatabase, openTestDatabase, runMigrations } from "../src/shared/db";
import { runDurableWorkerOnce } from "../src/shared/durable-queue";
import { createPaystackPaymentProvider } from "../src/shared/payments";

test("published football and academy plans derive major commercial totals from minor units", () => {
  const total = (definition: typeof NEO_FOOTBALL_COMPETITION_EXAMPLE) =>
    programmePaymentSlots(definition).reduce((sum, slot) => sum + slot.amountMinorUnits, 0) * definition.capacity.maxRecords;
  assert.equal(total(NEO_FOOTBALL_COMPETITION_EXAMPLE), 320_000_000);
  assert.equal(total(NEO_TRAINING_ACADEMY_EXAMPLE), 3_000_000_000);
  assert.equal(programmePaymentSlots(NEO_TRAINING_ACADEMY_EXAMPLE, "2030-03-09T17:00:00.000Z")[1]?.dueAt,
    "2030-04-08T17:00:00.000Z");
});

test("signed slot allocations drive exact instalment reminders and the verified payment notice", async () => {
  const db = openTestDatabase();
  try {
    await runMigrations(db);
    const owner = await createUser(db, { phoneNumber: "+2348014900004", name: "Tuition Manager", roles: ["merchant_owner"] });
    const workspace = await createNeoWorkspace(db, { actorUserId: owner.id, name: "Scheduled Tuition", environment: "test" });
    const actor = { workspaceId: workspace.id, actorUserId: owner.id };
    const definition = structuredClone(NEO_TRAINING_ACADEMY_EXAMPLE);
    definition.scheduledActions[0]!.trigger.offsetDays = 0;
    definition.scheduledActions.push({
      key: "paid_notice", trigger: { type: "on_payment_verified" }, action: { type: "notify", capability: "notifications" },
    });
    const draft = await createNeoApplicationDraft(db, { ...actor, key: "scheduled-tuition", name: "Scheduled Tuition", definition });
    const application = { ...actor, definitionId: draft.id };
    const preview = await previewNeoApplicationDefinition(db, application);
    const published = await publishNeoApplicationDefinition(db, { ...application, expectedDigest: preview.digestSha256 });
    const instance = await createProgrammeInstance(db, { ...application, key: "scheduled", name: "Scheduled" });
    const programme = { ...actor, instanceId: instance.id };
    const now = "2030-03-09T17:00:00.000Z";
    await transitionProgrammeInstanceStatus(db, { ...programme, to: "open", now });
    const submission = await createProgrammeSubmission(db, { ...programme, kind: "application", now });
    const subject = { ...actor, submissionId: submission.id };
    await transitionProgrammeSubmissionStatus(db, { ...subject, to: "submitted", now });
    const secret = "sk_test_programme_schedule_fixture";
    const provider = createNeoProgrammeSandboxPaystackProvider(secret);
    function reserveFor(submissionId: string, instalmentKey: string, operationKey = `pay-${instalmentKey}`) {
      return reserveNeoProgrammePayment(db, {
        ...programme, submissionId, provider: "paystack", ruleKey: "tuition",
        instalmentKey, operationKey, now,
      });
    }
    function sign(rawBody: string) {
      return { rawBody, signature: createHmac("sha512", secret).update(rawBody).digest("hex") };
    }
    async function captureReserved(intent: Awaited<ReturnType<typeof reserveFor>>, id: number) {
      const rawBody = JSON.stringify({
        event: "charge.success", data: { id, reference: intent.providerReference, status: "success",
          amount: intent.amountMinorUnits, currency: intent.currency, paid_at: now,
          metadata: { orderId: intent.id, orderNumber: intent.providerReference },
        },
      });
      const payload = sign(rawBody);
      assert.equal((await receiveNeoProgrammePaymentWebhook(db, provider, payload, new Date(now))).disposition, "allocated");
      assert.equal((await receiveNeoProgrammePaymentWebhook(db, provider, payload, new Date(now))).duplicate, true);
    }
    const capture = async (instalmentKey: string, id: number) => await captureReserved(await reserveFor(submission.id, instalmentKey), id);
    await capture("second", 821);
    const handedOff: string[] = [];
    const handlers = {
      inbox: () => undefined, outbox: () => undefined,
      scheduledOutbox: buildNeoScheduledOutboxHandler({
        closeProgramme: closeNeoProgrammeFromScheduledAction,
        handoff: async (_tx, { ruleKey }) => { handedOff.push(ruleKey); },
      }),
    };
    assert.equal((await runDurableWorkerOnce(db, handlers, { now })).outbox?.status, "completed");
    assert.deepEqual(handedOff, ["instalment_reminder"]);
    await capture("first", 822);
    await capture("third", 823);
    assert.equal((await runDurableWorkerOnce(db, handlers, { now })).outbox?.status, "completed");
    assert.deepEqual(handedOff, ["instalment_reminder", "paid_notice"]);
    assert.deepEqual(await db.query(
      "SELECT COUNT(*) AS count FROM neo_scheduled_actions WHERE workspace_id = $1 AND submission_id = $2 AND rule_key = 'paid_notice'",
      [workspace.id, submission.id],
    ), [{ count: 1 }]);
    for (const refundFirst of [false, true]) {
      const applicant = await createProgrammeSubmission(db, { ...programme, kind: "application", now });
      await transitionProgrammeSubmissionStatus(db, { ...actor, submissionId: applicant.id, to: "submitted", now });
      const sequence = refundFirst ? 840 : 830;
      await captureReserved(await reserveFor(applicant.id, "second"), sequence + 1);
      await captureReserved(await reserveFor(applicant.id, "third"), sequence + 2);
      const first = await reserveFor(applicant.id, "first");
      const refund = sign(JSON.stringify({
        event: "refund.processed", data: { transaction: { id: sequence + 3, reference: first.providerReference },
          refund_reference: `schedule-refund-${sequence}`, refund_amount: first.amountMinorUnits, currency: first.currency },
      }));
      if (refundFirst) assert.equal((await receiveNeoProgrammePaymentWebhook(db, provider, refund, new Date(now))).disposition, "refund_review");
      await captureReserved(first, sequence + 3);
      if (!refundFirst) assert.equal((await receiveNeoProgrammePaymentWebhook(db, provider, refund, new Date(now))).disposition, "refunded");
      const run = async () => (await runDurableWorkerOnce(db, handlers, { now })).outbox;
      for (let index = 0; index < (refundFirst ? 1 : 2); index += 1) assert.equal((await run())?.status, "completed");
      const paidNotices = () => db.query<{ outcome: string | null }>(
        `SELECT command.response_json::jsonb ->> 'outcome' AS outcome
         FROM neo_scheduled_actions action JOIN outbox_commands command ON command.tenant_id = action.workspace_id AND command.id = action.outbox_id
         WHERE action.workspace_id = $1 AND action.submission_id = $2 AND action.rule_key = 'paid_notice'
         ORDER BY outcome`, [workspace.id, applicant.id],
      );
      assert.deepEqual(await paidNotices(), refundFirst ? [] : [{ outcome: "condition_false" }]);
      await captureReserved(await reserveFor(applicant.id, "first", "repay-first"), sequence + 4);
      assert.equal((await run())?.status, "completed");
      assert.equal(await run(), undefined);
      assert.deepEqual(await paidNotices(), refundFirst ? [{ outcome: "handed_off" }]
        : [{ outcome: "condition_false" }, { outcome: "handed_off" }]);
    }

    const recipient = await createUser(db, { phoneNumber: "+2348014900099", name: "Student", roles: ["buyer"] });
    const channel = "in_app";
    const routeKey = "in_app_tuition";
    await configureNeoMessageChannel(db, { ...actor, channel, routeKey, enabled: true, currency: "NGN", estimate: 0, limit: 0 },
      new Map([[routeKey, { workspaceId: workspace.id, channel }]]));
    const inbox = { workspaceId: workspace.id, actorUserId: recipient.id };
    for (const [purpose, body] of [["instalment_reminder", "Payment due"], ["paid_notice", "Payment verified"]] as const) {
      await approveNeoMessageTemplate(db, { ...actor, versionId: published.version.id, channel, purpose, capabilityKey: "notifications", body });
      await setNeoMessagePreference(db, { ...inbox, channel, purpose, consented: true });
    }
    const student = await createProgrammeSubmission(db, { ...programme, kind: "application", now });
    const scope = { ...programme, submissionId: student.id };
    await inviteNeoMessageRecipient(db, { ...scope, recipientUserId: recipient.id });
    await bindNeoMessageRecipient(db, { ...scope, actorUserId: recipient.id });
    await transitionProgrammeSubmissionStatus(db, { ...actor, submissionId: student.id, to: "submitted", now });
    const worker = {
      inbox: () => undefined,
      outbox: (command: Parameters<typeof dispatchNeoApplicationMessage>[1]) =>
        dispatchNeoApplicationMessage(db, command, undefined, () => new Date(now), isNeoProgrammeMessageSourceEligible),
      scheduledOutbox: buildNeoScheduledOutboxHandler({
        closeProgramme: closeNeoProgrammeFromScheduledAction, handoff: handoffNeoScheduledMessage,
      }),
    };
    const step = async () => assert.equal((await runDurableWorkerOnce(db, worker, { now })).outbox?.status, "completed");
    const messages = async () => (await listNeoInAppMessages(db, inbox)).map(row => row.rendered_body);
    await step(); // Hand off the first instalment reminder before its payment arrives.
    const tuition = await reserveFor(student.id, "first");
    await captureReserved(tuition, 851);
    await step();
    assert.deepEqual(await messages(), []);
    await captureReserved(await reserveFor(student.id, "second"), 852);
    await captureReserved(await reserveFor(student.id, "third"), 853);
    await step(); // Refund after handoff but before delivery.
    const reversal = sign(JSON.stringify({
      event: "refund.processed", data: { transaction: { id: 851, reference: tuition.providerReference },
        refund_reference: "notice-reversal", refund_amount: tuition.amountMinorUnits, currency: tuition.currency },
    }));
    assert.equal((await receiveNeoProgrammePaymentWebhook(db, provider, reversal, new Date(now))).disposition, "refunded");
    await step();
    assert.deepEqual(await messages(), []);
    assert.deepEqual(await db.queryOne(
      "SELECT COUNT(*) AS count FROM neo_application_messages WHERE submission_id = $1 AND status = 'suppressed'", [student.id],
    ), { count: 2 });
    await captureReserved(await reserveFor(student.id, "first", "restore-notice"), 854);
    await step();
    await step();
    assert.deepEqual(await messages(), ["Payment verified"]);

    // An older payment without a slot freezes reminders, including a message already queued.
    for (const queued of [true, false]) {
      const legacy = await createProgrammeSubmission(db, { ...programme, kind: "application", now });
      const identity = { ...programme, submissionId: legacy.id };
      await inviteNeoMessageRecipient(db, { ...identity, recipientUserId: recipient.id });
      await bindNeoMessageRecipient(db, { ...identity, actorUserId: recipient.id });
      await transitionProgrammeSubmissionStatus(db, { ...actor, submissionId: legacy.id, to: "submitted", now });
      if (queued) {
        assert.deepEqual((await runDurableWorkerOnce(db, worker, { now })).outbox?.response, { outcome: "handed_off" });
      }
      await recordProgrammePaymentEvent(db, {
        ...identity, providerEventKey: `legacy-${legacy.id}`, status: "verified", amountMinorUnits: 1, currency: "NGN", now,
      });
      const plan = await getNeoProgrammePaymentPlan(db, identity);
      assert.equal(plan.hasUnlinkedEvidence, true);
      assert.ok(plan.slots.every(slot => slot.reminders.length === 0));
      assert.deepEqual((await runDurableWorkerOnce(db, worker, { now })).outbox?.response,
        { outcome: queued ? "suppressed" : "payment_reconciliation_required" });
      assert.deepEqual(await messages(), ["Payment verified"]);
    }
    assert.equal((await runDurableWorkerOnce(db, worker, { now })).outbox, undefined);
  } finally {
    await db.close();
  }
});

test("reservations bind signed checkout, refund and reconciliation to their exact instalment and transaction", async (t) => {
  const schema = `test_payment_${randomUUID().replaceAll("-", "")}`;
  const db = openDatabase(process.env.NEO_TEST_POSTGRES_URL!, { schema });
  try {
    await runMigrations(db);
    const owner = await createUser(db, { phoneNumber: "+2348014900001", name: "Tuition Lead", roles: ["merchant_owner"] });
    const reviewer = await createUser(db, { phoneNumber: "+2348014900007", name: "Admissions Reviewer", roles: ["buyer"] });
    const workspace = await createNeoWorkspace(db, { actorUserId: owner.id, name: "Tuition", environment: "test" });
    const actor = { workspaceId: workspace.id, actorUserId: owner.id };
    const definition = structuredClone(NEO_TRAINING_ACADEMY_EXAMPLE);
    definition.pages.push({ key: "finance", title: "Tuition payments", components: [{ key: "balances", type: "financial_summary" }] });
    const draft = await createNeoApplicationDraft(db, { ...actor, key: "tuition", name: "Tuition", definition });
    const application = { ...actor, definitionId: draft.id };
    const preview = await previewNeoApplicationDefinition(db, application);
    await publishNeoApplicationDefinition(db, { ...application, expectedDigest: preview.digestSha256 });
    const instance = await createProgrammeInstance(db, { ...application, key: "intake", name: "Intake" });
    const programme = { ...actor, instanceId: instance.id };
    const financePage = { ...programme, pageKey: "finance" };
    const invitation = await createNeoWorkspaceInvitation(db, {
      ...actor, invitedPhoneNumber: "+2348014900007", roleKey: "reviewer",
      scopes: [{ type: "application", ref: draft.id }], expiresAt: new Date(Date.now() + 120_000).toISOString(),
    });
    await acceptNeoWorkspaceInvitation(db, { actorUserId: reviewer.id, token: invitation.token });
    await transitionProgrammeInstanceStatus(db, { ...programme, to: "open" });
    const submission = await createProgrammeSubmission(db, { ...programme, kind: "application" });
    const reserve = {
      ...programme, submissionId: submission.id, ruleKey: "tuition", instalmentKey: "first",
      operationKey: "first-tuition", provider: "paystack" as const, now: "2030-03-09T17:00:00.000Z",
    };
    await assert.rejects(reserveNeoProgrammePayment(db, reserve), { code: "unavailable" });
    await transitionProgrammeSubmissionStatus(db, { ...actor, submissionId: submission.id, to: "submitted", now: reserve.now });
    const payment = await reserveNeoProgrammePayment(db, reserve);
    assert.equal(payment.amountMinorUnits, 5_000_000);
    assert.equal(payment.currency, "NGN");
    assert.equal(payment.expiresAt, "2030-03-09T17:30:00.000Z");
    assert.deepEqual(await reserveNeoProgrammePayment(db, reserve), payment);
    await assert.rejects(reserveNeoProgrammePayment(db, { ...reserve, instalmentKey: "second" }), { code: "conflict" });
    await assert.rejects(reserveNeoProgrammePayment(db, { ...reserve, operationKey: "another-checkout" }), { code: "conflict" });
    const retry = await reserveNeoProgrammePayment(db, { ...reserve, operationKey: "another-checkout", now: payment.expiresAt });
    assert.notEqual(retry.providerReference, payment.providerReference);
    const secretKey = "sk_test_neo_programme_fixture";
    const provider = createNeoProgrammeSandboxPaystackProvider(secretKey);
    let checkoutCalls = 0;
    const sandbox = { environment: "test", provider };
    const unsafeAdapter = createPaystackPaymentProvider({ secretKey: "sk_live_synthetic_rejected_fixture" });
    const networkFetch = globalThis.fetch;
    const fetchMock = t.mock.method(globalThis, "fetch", async (url: string, input: RequestInit) => {
      assert.equal(url, "https://api.paystack.co/transaction/initialize");
      checkoutCalls += 1;
      assert.deepEqual(JSON.parse(await new Response(input.body).text()), {
        amount: 5_000_000, currency: "NGN", email: `payments+${retry.providerReference}@neo.africa`,
        metadata: { orderId: retry.id, orderNumber: retry.providerReference }, reference: retry.providerReference,
      });
      assert.equal(new Headers(input.headers).get("authorization"), `Bearer ${secretKey}`);
      return Response.json({ status: true, data: {
        reference: retry.providerReference, authorization_url: "https://checkout.paystack.com/synthetic",
      } });
    });
    const checkoutInput = { ...reserve, operationKey: "another-checkout", now: payment.expiresAt };
    assert.throws(() => createNeoProgrammeSandboxPaystackProvider("sk_live_synthetic_rejected_fixture"), { code: "unavailable" });
    await assert.rejects(startNeoProgrammeSandboxCheckout(db, checkoutInput, { ...sandbox, provider: unsafeAdapter }), { code: "unavailable" });
    await assert.rejects(startNeoProgrammeSandboxCheckout(db, checkoutInput, { ...sandbox, environment: "production" }), { code: "unavailable" });
    const [firstCheckout, secondCheckout] = await Promise.all([
      startNeoProgrammeSandboxCheckout(db, checkoutInput, sandbox),
      startNeoProgrammeSandboxCheckout(db, checkoutInput, sandbox),
    ]);
    assert.deepEqual(secondCheckout, firstCheckout);
    assert.equal(firstCheckout.checkoutUrl, "https://checkout.paystack.com/synthetic");
    assert.equal(checkoutCalls, 1);
    fetchMock.mock.restore();
    assert.equal(globalThis.fetch, networkFetch);
    const paidAt = "2030-03-09T17:31:00.000Z";
    const signed = (intent: typeof payment, id: number | undefined, amount: number, orderId = intent.id, confirmedAt: string | null = paidAt) => {
      const rawBody = JSON.stringify({
        event: "charge.success", data: {
          id, reference: intent.providerReference, status: "success", amount, currency: intent.currency, paid_at: confirmedAt ?? undefined,
          metadata: { orderId, orderNumber: intent.providerReference },
        },
      });
      return { rawBody, signature: createHmac("sha512", secretKey).update(rawBody).digest("hex") };
    };
    const receivedAt = new Date("2030-03-09T17:32:00.000Z");
    const correct = signed(retry, 102, 5_000_000);
    await assert.rejects(receiveNeoProgrammePaymentWebhook(db, provider, { ...correct, signature: "wrong" }, receivedAt), /Invalid Paystack webhook signature/);
    await assert.rejects(receiveNeoProgrammePaymentWebhook(db, provider, signed(retry, undefined, 5_000_000), receivedAt), { code: "invalid_input" });
    assert.deepEqual(await db.queryOne("SELECT COUNT(*) AS count FROM neo_programme_payment_receipts WHERE intent_id = $1", [retry.id]), { count: 0 });
    await assert.rejects(receiveNeoProgrammePaymentWebhook(db, provider, signed(retry, 101, 5_000_000, "other-intent"), receivedAt), { code: "not_found" });
    assert.equal((await receiveNeoProgrammePaymentWebhook(db, provider, signed(retry, 101, 6_000_000), receivedAt)).disposition, "reconcile_amount");
    assert.equal((await receiveNeoProgrammePaymentWebhook(db, provider, signed(payment, 103, 5_000_000), receivedAt)).disposition, "refund_review");
    assert.deepEqual(await db.queryOne("SELECT COUNT(*) AS count FROM neo_programme_payment_events WHERE submission_id = $1", [submission.id]), { count: 0 });
    const allocated = await receiveNeoProgrammePaymentWebhook(db, provider, correct, receivedAt);
    assert.deepEqual(allocated, { intentId: retry.id, disposition: "allocated", duplicate: false });
    assert.deepEqual(await receiveNeoProgrammePaymentWebhook(db, provider, correct, receivedAt), { ...allocated, duplicate: true });
    await assert.rejects(receiveNeoProgrammePaymentWebhook(db, provider, signed(retry, 102, 6_000_000), receivedAt), { code: "conflict" });
    assert.deepEqual(await db.queryOne("SELECT payment_status FROM neo_programme_submissions WHERE id = $1", [submission.id]),
      { payment_status: "partially_paid" });
    assert.deepEqual(await db.queryOne("SELECT COUNT(*) AS count FROM neo_programme_payment_events WHERE submission_id = $1", [submission.id]), { count: 1 });
    assert.deepEqual((await loadNeoGeneratedPage(db, financePage)).components[0]?.content, {
      kind: "summary", items: [
        { label: "Verified payments", value: "NGN 50,000.00", money: { minorUnits: "5000000", currency: "NGN" } },
        { label: "Refunds", value: "NGN 0.00", money: { minorUnits: "0", currency: "NGN" } },
        { label: "Net received", value: "NGN 50,000.00", money: { minorUnits: "5000000", currency: "NGN" } },
      ],
    });
    const server = createAppServer({
      db, paymentProvider: sandbox.provider, env: {
        APP_ENV: "test", APP_URL: "http://localhost", PROCESS_ROLE: "web", RUN_LIVE_INTEGRATION_TESTS: false,
        MOCK_WHATSAPP_PROVIDER: true, MOCK_AI_PROVIDER: true, MOCK_PAYMENT_PROVIDER: true, MOCK_LOGISTICS_PROVIDER: true,
        MOCK_IDENTITY_PROVIDER: true, MOCK_UPLOAD_PROVIDER: true, PAYSTACK_SECRET_KEY: secretKey,
      },
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    t.mock.timers.enable({ apis: ["Date"], now: receivedAt });
    try {
      const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/webhooks/neo-core/paystack`;
      const submit = (signature: string) => fetch(url, {
        method: "POST", body: correct.rawBody, headers: { "x-paystack-signature": signature, "content-type": "application/json" },
      });
      assert.equal((await submit("wrong")).status, 401);
      const replay = await submit(correct.signature);
      assert.equal(replay.status, 200);
      assert.deepEqual(await replay.json(), { ok: true, duplicate: true });
    } finally {
      t.mock.timers.reset();
      await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    }
    const refundBody = (amount: number, caseId: string | undefined, transactionId = 102, reference = retry.providerReference) => {
      const rawBody = JSON.stringify({
        event: "refund.processed",
        data: { transaction: { id: transactionId, reference }, refund_reference: caseId, refund_amount: amount, currency: "NGN" },
      });
      return { rawBody, signature: createHmac("sha512", secretKey).update(rawBody).digest("hex") };
    };
    const verifiedRefund = refundBody(2_000_000, "first-refund");
    await assert.rejects(receiveNeoProgrammePaymentWebhook(db, provider, refundBody(2_000_000, undefined), receivedAt), { code: "invalid_input" });
    assert.deepEqual(await receiveNeoProgrammePaymentWebhook(db, provider, verifiedRefund, receivedAt),
      { intentId: retry.id, disposition: "refunded", duplicate: false });
    assert.equal((await receiveNeoProgrammePaymentWebhook(db, provider, verifiedRefund, receivedAt)).duplicate, true);
    assert.equal((await receiveNeoProgrammePaymentWebhook(db, provider, refundBody(4_000_000, "oversized-refund"), receivedAt)).disposition, "refund_review");
    assert.deepEqual(await db.queryOne(
      "SELECT COUNT(*) AS count FROM neo_programme_payment_events WHERE submission_id = $1 AND status = 'refunded'", [submission.id],
    ), { count: 1 });
    assert.equal((await receiveNeoProgrammePaymentWebhook(db, provider, refundBody(6_000_000, "unallocated-refund", 101), receivedAt)).disposition,
      "refund_reconciled");
    assert.equal((await receiveNeoProgrammePaymentWebhook(db, provider,
      refundBody(5_000_000, "late-capture-refund", 103, payment.providerReference), receivedAt)).disposition, "refund_reconciled");
    const summary = await exportNeoProgrammePaymentSummary(db, programme);
    assert.equal(summary.maximumMinorUnits, 3_000_000_000);
    assert.deepEqual(summary.rows, [{
      submissionId: submission.id, submissionStatus: "submitted", verifiedMinorUnits: 5_000_000, refundedMinorUnits: 2_000_000,
      outstandingMinorUnits: 12_000_000, pendingReconciliation: 1,
    }]);
    const refundedPage = await loadNeoGeneratedPage(db, financePage);
    assert.deepEqual(refundedPage.components[0]?.content, {
      kind: "summary", items: [
        { label: "Verified payments", value: "NGN 50,000.00", money: { minorUnits: "5000000", currency: "NGN" } },
        { label: "Refunds", value: "NGN 20,000.00", money: { minorUnits: "2000000", currency: "NGN" } },
        { label: "Net received", value: "NGN 30,000.00", money: { minorUnits: "3000000", currency: "NGN" } },
      ],
    });
    assert.match(renderNeoGeneratedPage(refundedPage, "/workspace/programmes/workspace/instance", "finance"),
      /<dt>Net received<\/dt><dd>NGN 30,000\.00<\/dd>/);
    await assert.rejects(loadNeoGeneratedPage(db, { ...financePage, actorUserId: reviewer.id }), { code: "forbidden" });
    const recoverBalance = await reserveNeoProgrammePayment(db, { ...reserve, operationKey: "balance-after-refund", now: receivedAt.toISOString() });
    assert.equal(recoverBalance.amountMinorUnits, 2_000_000);
    assert.equal((await receiveNeoProgrammePaymentWebhook(db, provider, signed(recoverBalance, 104, 2_000_000), receivedAt)).disposition,
      "refund_review"); // The reported time predates this reservation.
    for (const [table, mutation] of [
      ["neo_programme_payment_events", "UPDATE neo_programme_payment_events SET amount_minor_units = amount_minor_units - 1"],
      ["neo_programme_payment_receipts", "DELETE FROM neo_programme_payment_receipts"],
      ["neo_programme_payment_refunds", "DELETE FROM neo_programme_payment_refunds"],
    ]) {
      await assert.rejects(db.execute(`${mutation} WHERE submission_id = $1`, [submission.id]), { code: "23514" }, table);
    }
    const reopened = openDatabase(process.env.NEO_TEST_POSTGRES_URL!, { schema, dropSchemaOnClose: false });
    try {
      const plan = await getNeoProgrammePaymentPlan(reopened, reserve);
      assert.deepEqual(plan.slots.find((slot) => slot.instalmentKey === "second")?.reminders,
        [{ key: "instalment_reminder", dueAt: "2030-04-05T17:00:00.000Z" }]);
      assert.equal(plan.slots.find((slot) => slot.instalmentKey === "first")?.verifiedMinorUnits, 3_000_000);
      assert.equal(plan.hasUnlinkedEvidence, false);
    } finally {
      await reopened.close();
    }
    assert.equal((await receiveNeoProgrammePaymentWebhook(db, provider, refundBody(1_000_000, "second-refund"), receivedAt)).disposition, "refunded");
    assert.equal((await reserveNeoProgrammePayment(db, { ...reserve, operationKey: "balance-after-refund" })).id, recoverBalance.id);
    const secondSlot = { ...reserve, instalmentKey: "second", operationKey: "interrupted-initialization" };
    const interrupted = await reserveNeoProgrammePayment(db, secondSlot);
    await db.execute("UPDATE neo_programme_payment_intents SET status = 'initializing' WHERE id = $1", [interrupted.id]);
    let verifiedStatus = "pending";
    const verifyFetch = t.mock.method(globalThis, "fetch", async (url: string) => {
      assert.equal(url, `https://api.paystack.co/transaction/verify/${interrupted.providerReference}`);
      return Response.json({ status: true, data: { reference: interrupted.providerReference, domain: "test", status: verifiedStatus } });
    });
    const afterExpiry = { ...secondSlot, now: interrupted.expiresAt };
    const held = await startNeoProgrammeSandboxCheckout(db, afterExpiry, sandbox);
    assert.equal(held.status, "review");
    assert.equal(held.checkoutUrl, undefined);
    await assert.rejects(reserveNeoProgrammePayment(db, { ...afterExpiry, operationKey: "replacement" }), { code: "conflict" });
    verifiedStatus = "failed";
    const recovered = await reconcileNeoProgrammeSandboxCheckout(db, { ...afterExpiry, intentId: interrupted.id }, sandbox);
    assert.equal(recovered.status, "expired");
    assert.equal(verifyFetch.mock.callCount(), 2);
    verifyFetch.mock.restore();
    assert.notEqual((await reserveNeoProgrammePayment(db, { ...afterExpiry, operationKey: "replacement" })).providerReference,
      interrupted.providerReference);
    const thirdSlot = { ...reserve, instalmentKey: "third", operationKey: "recovered-same-reference" };
    const unstarted = await reserveNeoProgrammePayment(db, thirdSlot);
    await db.execute("UPDATE neo_programme_payment_intents SET status = 'initializing' WHERE id = $1", [unstarted.id]);
    let currentProviderStatus: string | undefined;
    let initializations = 0;
    const restoreFetch = t.mock.method(globalThis, "fetch", async (url: string, input: RequestInit) => {
      if (url === "https://api.paystack.co/transaction/initialize") {
        initializations += 1;
        assert.equal(JSON.parse(await new Response(input.body).text()).reference, unstarted.providerReference);
        return Response.json({ status: true, data: { reference: unstarted.providerReference, authorization_url: "https://checkout.paystack.com/recovered" } });
      }
      assert.equal(url, `https://api.paystack.co/transaction/verify/${unstarted.providerReference}`);
      return currentProviderStatus === undefined ? Response.json({ status: false }, { status: 404 })
        : Response.json({ status: true, data: { reference: unstarted.providerReference, domain: "test", status: currentProviderStatus } });
    });
    const restored = await startNeoProgrammeSandboxCheckout(db, { ...thirdSlot, now: unstarted.expiresAt }, sandbox);
    assert.equal(restored.providerReference, unstarted.providerReference);
    assert.equal(restored.checkoutUrl, "https://checkout.paystack.com/recovered");
    currentProviderStatus = "pending";
    const usable = await reconcileNeoProgrammeSandboxCheckout(db, {
      ...thirdSlot, intentId: restored.id, now: unstarted.expiresAt,
    }, sandbox);
    assert.equal(usable.status, "pending");
    assert.equal(usable.checkoutUrl, restored.checkoutUrl);
    currentProviderStatus = "failed";
    const heldIssuedLink = await startNeoProgrammeSandboxCheckout(db, { ...thirdSlot, now: restored.expiresAt }, sandbox);
    assert.equal(heldIssuedLink.status, "review");
    assert.equal(heldIssuedLink.checkoutUrl, undefined);
    await assert.rejects(reserveNeoProgrammePayment(db, { ...thirdSlot, operationKey: "unsafe-replacement", now: restored.expiresAt }),
      { code: "conflict" });
    assert.equal(initializations, 1);
    restoreFetch.mock.restore();
    const signedReturn = refundBody(restored.amountMinorUnits, "refund-arrives-first", 106, restored.providerReference);
    const lateAt = new Date(Date.parse(restored.expiresAt) + 60_000);
    assert.equal((await receiveNeoProgrammePaymentWebhook(db, provider, signedReturn, lateAt)).disposition, "refund_review");
    const lateCapture = signed(restored, 106, restored.amountMinorUnits, restored.id, lateAt.toISOString());
    assert.equal((await receiveNeoProgrammePaymentWebhook(db, provider, lateCapture, lateAt)).disposition, "refund_review");
    assert.deepEqual(await receiveNeoProgrammePaymentWebhook(db, provider, signedReturn, lateAt), {
      duplicate: true, disposition: "refund_reconciled", intentId: restored.id,
    });
    assert.equal((await receiveNeoProgrammePaymentWebhook(db, provider, lateCapture, lateAt)).duplicate, true);
    const thirdReplacement = await reserveNeoProgrammePayment(db, { ...thirdSlot, operationKey: "replacement-after-full-refund", now: lateAt.toISOString() });
    assert.equal(thirdReplacement.amountMinorUnits, restored.amountMinorUnits);
    assert.notEqual(thirdReplacement.providerReference, restored.providerReference);

    const issueForWithdrawal = t.mock.method(globalThis, "fetch", async (url: string, input: RequestInit) => {
      assert.equal(url, "https://api.paystack.co/transaction/initialize");
      const request = JSON.parse(await new Response(input.body).text()) as { reference: string };
      return Response.json({ status: true, data: { reference: request.reference, authorization_url: "https://checkout.paystack.com/withdrawn" } });
    });
    assert.equal((await startNeoProgrammeSandboxCheckout(db, { ...thirdSlot, operationKey: "replacement-after-full-refund", now: lateAt.toISOString() }, sandbox)).checkoutUrl,
      "https://checkout.paystack.com/withdrawn");
    issueForWithdrawal.mock.restore();
    await transitionProgrammeSubmissionStatus(db, { ...actor, submissionId: submission.id, to: "withdrawn" });
    assert.deepEqual(await db.queryOne("SELECT status FROM neo_programme_payment_intents WHERE id = $1", [recoverBalance.id]), { status: "cancelled" });
    const cancelled = (await exportNeoProgrammePaymentSummary(db, programme)).rows[0];
    assert.deepEqual(cancelled?.checkoutReviewIntentIds, [thirdReplacement.id]);
    assert.equal((await receiveNeoProgrammePaymentWebhook(db, provider,
      signed(thirdReplacement, 107, thirdReplacement.amountMinorUnits, thirdReplacement.id, lateAt.toISOString()), lateAt)).disposition, "refund_review");
    await receiveNeoProgrammePaymentWebhook(db, provider,
      refundBody(thirdReplacement.amountMinorUnits, "withdrawal-refund", 107, thirdReplacement.providerReference), lateAt);
    assert.equal((await exportNeoProgrammePaymentSummary(db, programme)).rows[0]?.checkoutReviewIntentIds, undefined);
    const balances = [];
    for (const refundFirst of [false, true]) {
      const application = await createProgrammeSubmission(db, { ...programme, kind: "application" });
      await transitionProgrammeSubmissionStatus(db, { ...actor, submissionId: application.id, to: "submitted", now: paidAt });
      const applicant = { ...programme, submissionId: application.id };
      const onTime = await reserveNeoProgrammePayment(db, { ...reserve, ...applicant, operationKey: "callback-order", now: paidAt });
      const transactionId = refundFirst ? 109 : 108;
      const receipt = signed(onTime, transactionId, 5_000_000);
      const refund = refundBody(2_000_000, `order-${transactionId}`, transactionId, onTime.providerReference);
      const oversized = refundBody(6_000_000, `oversized-order-${transactionId}`, transactionId, onTime.providerReference);
      if (refundFirst) {
        assert.equal((await receiveNeoProgrammePaymentWebhook(db, provider, oversized, receivedAt)).disposition, "refund_review");
        assert.equal((await receiveNeoProgrammePaymentWebhook(db, provider, refund, receivedAt)).disposition, "refund_review");
      }
      assert.equal((await receiveNeoProgrammePaymentWebhook(db, provider, receipt, receivedAt)).disposition, "allocated");
      if (!refundFirst) assert.equal((await receiveNeoProgrammePaymentWebhook(db, provider, oversized, receivedAt)).disposition, "refund_review");
      const posted = await receiveNeoProgrammePaymentWebhook(db, provider, refund, receivedAt);
      assert.equal(posted.disposition, "refunded");
      assert.equal(posted.duplicate, refundFirst);
      const plan = await getNeoProgrammePaymentPlan(db, applicant);
      const report = (await exportNeoProgrammePaymentSummary(db, programme)).rows.find((row) => row.submissionId === application.id);
      assert.equal(report?.pendingReconciliation, 1);
      assert.equal(report?.verifiedMinorUnits, 5_000_000);
      assert.equal(report?.refundedMinorUnits, 2_000_000);
      balances.push(plan.slots.find(({ instalmentKey }) => instalmentKey === "first")?.outstandingMinorUnits);
      const wrongAmount = await reserveNeoProgrammePayment(db, { ...reserve, ...applicant, instalmentKey: "second", operationKey: "wrong-amount" });
      const wrongTransaction = refundFirst ? 111 : 110;
      const wrong = signed(wrongAmount, wrongTransaction, 6_000_000);
      const refunds = [4_000_000, 4_000_000, 2_000_000].map((amount, index) =>
        refundBody(amount, `wrong-amount-${wrongTransaction}-${2 - index}`, wrongTransaction, wrongAmount.providerReference));
      if (refundFirst) {
        for (const item of refunds) {
          assert.equal((await receiveNeoProgrammePaymentWebhook(db, provider, item, receivedAt)).disposition, "refund_review");
        }
      }
      assert.equal((await receiveNeoProgrammePaymentWebhook(db, provider, wrong, receivedAt)).disposition, "reconcile_amount");
      for (const [index, item] of refunds.entries()) {
        const result = await receiveNeoProgrammePaymentWebhook(db, provider, item, receivedAt);
        assert.equal(result.disposition, index === 1 ? "refund_review" : "refund_reconciled");
        assert.equal(result.duplicate, refundFirst);
      }
      const available = await reserveNeoProgrammePayment(db, { ...reserve, ...applicant, instalmentKey: "second", operationKey: "after-wrong-amount-refund" });
      assert.notEqual(available.providerReference, wrongAmount.providerReference);
      assert.equal((await getNeoProgrammePaymentPlan(db, applicant)).slots.find(({ instalmentKey }) =>
        instalmentKey === "second")?.outstandingMinorUnits, 5_000_000);
    }
    assert.deepEqual(balances, [2_000_000, 2_000_000]);
    assert.equal(definition.payments.closeWithRegistration, undefined);
    const closing = await createProgrammeInstance(db, {
      ...application, key: "closing-intake", name: "Closing intake", closesAt: "2030-03-09T17:30:30Z",
    });
    const closingProgramme = { ...actor, instanceId: closing.id };
    await transitionProgrammeInstanceStatus(db, { ...closingProgramme, to: "open", now: reserve.now });
    const closingApplication = await createProgrammeSubmission(db, { ...closingProgramme, kind: "application" });
    await transitionProgrammeSubmissionStatus(db, { ...actor, submissionId: closingApplication.id, to: "submitted", now: reserve.now });
    const legacyPayment = await reserveNeoProgrammePayment(db, {
      ...reserve, ...closingProgramme, submissionId: closingApplication.id, now: payment.expiresAt,
    });
    assert.equal(legacyPayment.expiresAt, "2030-03-09T18:00:00.000Z");
    await transitionProgrammeInstanceStatus(db, { ...closingProgramme, to: "closed", now: closing.closesAt });
    assert.deepEqual(await receiveNeoProgrammePaymentWebhook(db, provider, signed(legacyPayment, 114, 5_000_000), receivedAt),
      { intentId: legacyPayment.id, disposition: "allocated", duplicate: false });
    assert.deepEqual(await db.queryOne("SELECT payment_status FROM neo_programme_submissions WHERE id = $1", [closingApplication.id]),
      { payment_status: "partially_paid" });
    const local = await createNeoWorkspace(db, { actorUserId: owner.id, name: "Local programme", environment: "local" });
    await assert.rejects(recordProgrammePaymentEvent(db, {
      ...programme, workspaceId: local.id, submissionId: submission.id, providerEventKey: "unverified-claim",
      status: "verified", amountMinorUnits: 5_000_000, currency: "NGN",
    }), { code: "forbidden" });
    const timeCases = [
      ["2030-03-09T17:31:00Z", "2030-03-09T17:31:00.000Z"],
      ["2030-03-09T17:31:00.123456789Z", "2030-03-09T17:31:00.123Z"],
      ["2030-03-09T17:31:00.1+00:00", "2030-03-09T17:31:00.100Z"],
      ["2030-03-09T17:31:00+0000", "2030-03-09T17:31:00.000Z"],
      ["2030-03-09 17:31:00+0000", "2030-03-09T17:31:00.000Z"],
      ["2030-03-09T17:37:00Z", receivedAt.toISOString()],
    ] as const;
    for (const [index, [providerTime, expectedTime]] of timeCases.entries()) {
      const applicant = await createProgrammeSubmission(db, { ...programme, kind: "application" });
      await transitionProgrammeSubmissionStatus(db, { ...actor, submissionId: applicant.id, to: "submitted", now: reserve.now });
      const intent = await reserveNeoProgrammePayment(db, { ...reserve, submissionId: applicant.id, now: payment.expiresAt });
      const capture = signed(intent, 200 + index, intent.amountMinorUnits, intent.id, providerTime);
      const recorded = await receiveNeoProgrammePaymentWebhook(db, provider, capture, receivedAt);
      assert.equal(recorded.disposition, "allocated", providerTime);
      assert.deepEqual(await db.queryOne(
        "SELECT occurred_at FROM neo_programme_payment_events WHERE submission_id = $1", [applicant.id],
      ), { occurred_at: expectedTime });
      const replayed = await receiveNeoProgrammePaymentWebhook(db, provider, capture, new Date("2030-03-09T17:38:00Z"));
      assert.deepEqual(replayed, { ...recorded, duplicate: true });
    }
  } finally {
    await db.close();
  }
});

test("historical payment evidence stays visible without being silently assigned to an instalment", async (t) => {
  const db = openTestDatabase();
  try {
    await runMigrations(db);
    const owner = await createUser(db, { phoneNumber: "+2348014900002", name: "Finance Lead", roles: ["merchant_owner"] });
    const workspace = await createNeoWorkspace(db, { actorUserId: owner.id, name: "Historical Tuition", environment: "test" });
    const actor = { workspaceId: workspace.id, actorUserId: owner.id };
    const definition = structuredClone(NEO_TRAINING_ACADEMY_EXAMPLE);
    definition.capacity.maxRecords = 99_999;
    delete definition.capacity.maxAmountMinorUnits;
    definition.payments.rules = [
      { key: "deposit", label: "Deposit", schedule: "one_off", amountMinorUnits: 3_000_001 },
      { key: "tuition", label: "Tuition", schedule: "instalments", amountMinorUnits: 800_000_000_000,
        instalments: [
          { key: "first", label: "First", amountMinorUnits: 300_000_000_000, dueOffsetDays: 2 },
          { key: "second", label: "Second", amountMinorUnits: 500_000_000_000, dueOffsetDays: 14 },
        ],
      },
    ];
    const draft = await createNeoApplicationDraft(db, { ...actor, key: "historical", name: "Historical Tuition", definition });
    const application = { ...actor, definitionId: draft.id };
    const preview = await previewNeoApplicationDefinition(db, application);
    await publishNeoApplicationDefinition(db, { ...application, expectedDigest: preview.digestSha256 });
    const instance = await createProgrammeInstance(db, { ...application, key: "legacy-intake", name: "Intake" });
    const programme = { ...actor, instanceId: instance.id };
    await transitionProgrammeInstanceStatus(db, { ...programme, to: "open" });
    const partial = await createProgrammeSubmission(db, { ...programme, kind: "application" });
    const full = await createProgrammeSubmission(db, { ...programme, kind: "application" });
    const total = 800_003_000_001;
    for (const [submission, amount] of [[partial, 1_000_000], [full, total]] as const) {
      await transitionProgrammeSubmissionStatus(db, { ...actor, submissionId: submission.id, to: "submitted", now: "2030-03-09T17:00:00.000Z" });
      const existing = {
        ...programme, submissionId: submission.id, ruleKey: "deposit", operationKey: "already-reserved", now: "2030-03-09T17:00:00.000Z",
      };
      const reserved = await reserveNeoProgrammePayment(db, { ...existing, provider: "paystack" });
      const blockNetwork = t.mock.method(globalThis, "fetch", async () => assert.fail("Paid or unlinked evidence must block provider checkout."));
      const provider = createNeoProgrammeSandboxPaystackProvider("sk_test_legacy_fixture");
      const schema = (await db.queryOne<{ schema: string }>("SELECT current_schema() AS schema"))!.schema;
      const competingDb = openDatabase(process.env.NEO_TEST_POSTGRES_URL!, { schema, dropSchemaOnClose: false });
      try {
        await competingDb.query("SELECT 1");
        const { checkout, payment } = await withProgrammePaymentCollectionLock(db, existing, async () => {
          const checkout = startNeoProgrammeSandboxCheckout(competingDb, existing, { environment: "test", provider });
          void checkout.catch(() => undefined);
          const payment = await recordProgrammePaymentEvent(db, {
            ...programme, submissionId: submission.id, providerEventKey: `legacy-${submission.id}`,
            status: "verified", amountMinorUnits: amount, currency: "NGN",
          });
          return { checkout, payment };
        });
        assert.equal(payment.submission.paymentStatus, amount === total ? "verified" : "partially_paid");
        await assert.rejects(checkout, { code: "unavailable" });
      } finally {
        await competingDb.close();
      }
      assert.equal(blockNetwork.mock.callCount(), 0);
      blockNetwork.mock.restore();
      assert.deepEqual(await db.queryOne("SELECT status, checkout_url FROM neo_programme_payment_intents WHERE id = $1", [reserved.id]),
        { status: "cancelled", checkout_url: null });
      await assert.rejects(reserveNeoProgrammePayment(db, {
        ...programme, submissionId: submission.id, provider: "paystack", ruleKey: "deposit", operationKey: "possible-duplicate",
      }), { code: "unavailable" });
    }
    const report = await exportNeoProgrammePaymentSummary(db, programme);
    assert.equal(report.maximumMinorUnits, (99_999n * BigInt(total)).toString());
    for (const [submission, amount] of [[partial, 1_000_000], [full, total]] as const) {
      const row = report.rows.find((row) => row.submissionId === submission.id);
      assert.equal(row?.verifiedMinorUnits, amount);
      assert.equal(row?.outstandingMinorUnits, total - amount);
      assert.equal(row?.pendingReconciliation, 1);
      const plan = await getNeoProgrammePaymentPlan(db, { ...programme, submissionId: submission.id });
      assert.equal(plan.hasUnlinkedEvidence, true);
      assert.deepEqual(plan.slots.map(({ amountMinorUnits, verifiedMinorUnits, reminders }) => [amountMinorUnits, verifiedMinorUnits, reminders]),
        [[3_000_001, 0, []], [300_000_000_000, 0, []], [500_000_000_000, 0, []]]);
    }
  } finally {
    await db.close();
  }
});

test("the pre-payment migration keeps a known first submission date and holds ambiguous legacy reminders", async () => {
  const db = openTestDatabase();
  const legacyMigrations = await mkdtemp(join(tmpdir(), "neo-legacy-payment-"));
  try {
    const directory = resolve("db/migrations");
    for (const name of await readdir(directory)) {
      if (/^\d+_.+\.sql$/.test(name) && Number(name.split("_")[0]) < 128) {
        await symlink(join(directory, name), join(legacyMigrations, name));
      }
    }
    await runMigrations(db, legacyMigrations);
    const owner = await createUser(db, { phoneNumber: "+2348014900003", name: "Legacy Programme Lead", roles: ["merchant_owner"] });
    const workspace = await createNeoWorkspace(db, { actorUserId: owner.id, name: "Legacy Applications", environment: "test" });
    const actor = { workspaceId: workspace.id, actorUserId: owner.id };
    const draft = await createNeoApplicationDraft(db, { ...actor, key: "legacy", name: "Legacy", definition: NEO_TRAINING_ACADEMY_EXAMPLE });
    const application = { ...actor, definitionId: draft.id };
    const preview = await previewNeoApplicationDefinition(db, application);
    await publishNeoApplicationDefinition(db, { ...application, expectedDigest: preview.digestSha256 });
    const instance = await createProgrammeInstance(db, { ...application, key: "legacy-intake", name: "Legacy" });
    const programme = { ...actor, instanceId: instance.id };
    await transitionProgrammeInstanceStatus(db, { ...programme, to: "open" });
    const one = await createProgrammeSubmission(db, { ...programme, kind: "application" });
    const resubmitted = await createProgrammeSubmission(db, { ...programme, kind: "application" });
    const first = "2030-03-01T09:30:00.000Z";
    const latest = "2030-03-10T09:30:00.000Z";
    for (const [entry, dates] of [[one, [first]], [resubmitted, [first, latest]]] as const) {
      await db.execute("UPDATE neo_programme_submissions SET status = 'submitted', submitted_at = $2 WHERE id = $1",
        [entry.id, dates.at(-1)]);
      for (const [index, date] of dates.entries()) {
        await recordNeoWorkspaceAuditEvent(db, {
          workspaceId: workspace.id, actor: { type: "user", userId: owner.id }, subjectType: "neo_programme_submission",
          subjectId: entry.id, action: "neo.programme_submission.transitioned", now: date,
          metadata: { before: { status: index === 0 ? "draft" : "changes_requested" }, after: { status: "submitted" } },
        });
      }
    }
    await runMigrations(db);
    const known = await getNeoProgrammePaymentPlan(db, { ...programme, submissionId: one.id });
    const unclear = await getNeoProgrammePaymentPlan(db, { ...programme, submissionId: resubmitted.id });
    assert.equal(known.requiresDueDateReview, false);
    assert.equal(known.slots[0]?.dueAt, first);
    assert.equal(unclear.requiresDueDateReview, true);
    assert(unclear.slots.every((slot) => !slot.dueAt && slot.reminders.length === 0));
  } finally {
    await db.close();
    await rm(legacyMigrations, { recursive: true, force: true });
  }
});
