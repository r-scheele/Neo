import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";

import { createUser } from "../src/commerce/commerce";
import { billingBoundary } from "../src/neo-core/billing-period-calendar";
import { generateNeoDocument } from "../src/neo-core/documents";
import { createNeoServiceBilling, deliverPrepaidBillingReminder, enqueuePrepaidBillingReminder, erasePersonalServiceBilling, recordBillingPeriodExpiry, type BillingOwner, type VerifiedBillingPayment } from "../src/neo-core/service-billing-periods";
import { createNeoWorkspaceBilling, hasNeoSandboxBilling } from "../src/neo-core/workspace-billing";
import { createNeoWorkspace } from "../src/neo-core/workspaces";
import { openDatabase, runMigrations, testPostgresDatabaseUrl } from "../src/shared/db";

test("calendar periods keep the original anchor and resolve DST consistently", () => {
  const monthly = { duration: { unit: "month", count: 1 } as const, timeZone: "Africa/Lagos" };
  const anchor = new Date("2032-01-31T13:00:00Z");
  assert.equal(billingBoundary(anchor, 1, monthly).toISOString(), "2032-02-29T13:00:00.000Z");
  assert.equal(billingBoundary(anchor, 2, monthly).toISOString(), "2032-03-31T13:00:00.000Z");
  const weekly = { duration: { unit: "week", count: 1 } as const, timeZone: "America/New_York" };
  assert.equal(billingBoundary(new Date("2032-03-07T07:30:00Z"), 1, weekly).toISOString(), "2032-03-14T07:30:00.000Z");
  assert.equal(billingBoundary(new Date("2032-10-31T05:30:00Z"), 1, weekly).toISOString(), "2032-11-07T05:30:00.000Z");
});

test("lifecycle billing verifies full terms, renewal timing, pause, isolation, replay and erasure on PostgreSQL", async () => {
  const url = testPostgresDatabaseUrl();
  const schema = `test_service_billing_${randomUUID().replaceAll("-", "")}`;
  const db = openDatabase(url, { schema });
  let peer: ReturnType<typeof openDatabase> | undefined;
  try {
    await runMigrations(db);
    peer = openDatabase(url, { schema, dropSchemaOnClose: false });
    const first = await createUser(db, { phoneNumber: "+2348053000001", name: "Synthetic billing owner", roles: ["merchant_owner"] });
    const second = await createUser(db, { phoneNumber: "+2348053000002", name: "Synthetic other owner", roles: ["merchant_owner"] });
    const workspace = await createNeoWorkspace(db, { actorUserId: first.id, name: "Synthetic billing workspace", environment: "test" });
    const person = { kind: "person", userId: first.id } as const;
    const other = { kind: "person", userId: second.id } as const;
    const team = { kind: "workspace", workspaceId: workspace.id, actorUserId: first.id } as const;
    let now = new Date("2032-01-05T14:00:00Z");
    const clock = () => now;
    const failures = new Map<string, { invoiceId: string; attemptId: string }>();
    const options = { clock, environment: "test" as const,
      lookupVerifiedPayment: async (_db: unknown, ref: string) => evidence.get(ref),
      lookupFailedRenewal: async (_db: unknown, ref: string) => failures.get(ref),
      validateTaskOwner: async (_db: unknown, owner: BillingOwner, taskRef: string) =>
        owner.kind === "person" && owner.userId === second.id && taskRef === "synthetic-task",
    };
    const evidence = new Map<string, VerifiedBillingPayment>();
    const billing = createNeoServiceBilling(db, options);
    const billingPeer = createNeoServiceBilling(peer, options);
    const legacy = createNeoWorkspaceBilling(db, { clock });
    const week = { kind: "weekly", audience: "both", duration: { unit: "week", count: 1 },
      timeZone: "Africa/Lagos", capabilities: ["monitor"], renewal: "prepaid", refundPolicy: "synthetic",
      checkoutHours: 14 * 24, reminderHours: 24 };
    for (const [id, terms] of [
      ["weekly", week],
      ["with-grace", { ...week, kind: "business", audience: "workspace", graceHours: 48 }],
      ["monthly", { ...week, kind: "monthly", duration: { unit: "month", count: 1 } }],
      ["prepaid", { ...week, kind: "prepaid", duration: { unit: "day", count: 2 } }],
      ["trial", { ...week, kind: "trial", renewal: "none", duration: { unit: "hour", count: 1 } }],
      ["one-off", { ...week, kind: "one_off", renewal: "none", duration: { unit: "day", count: 1 } }],
    ] as const) {
      await db.execute(
        `INSERT INTO neo_billing_plan_versions (id,plan_key,version,display_name,limits,amount_minor_units,currency,lifecycle_terms)
         VALUES ($1,$1,1,'Synthetic plan','{"messages":1,"storage_bytes":1000000}',$3,'NGN',$2)`,
        [id, JSON.stringify(terms), id === "trial" ? 0 : 123],
      );
    }
    const confirm = async (owner: BillingOwner, id: string, action: Parameters<typeof billing.preview>[2]) => {
      const preview = await billing.preview(owner, id, action);
      return await billing.confirm(owner, preview);
    };
    const fake = async (invoiceId: string, ref: string, collectedAt: string) => {
      const invoice = (await db.queryOne<{
        id: string; workspace_id: string | null; personal_owner_id: string | null; amount_minor_units: number; currency: string;
      }>("SELECT * FROM neo_billing_invoices WHERE id = $1", [invoiceId]))!;
      evidence.set(ref, { invoiceId, workspaceId: invoice.workspace_id, personalOwnerId: invoice.personal_owner_id,
        amountMinorUnits: invoice.amount_minor_units, currency: invoice.currency, collectedAt,
        environment: "test", provider: "synthetic", account: "billing-tests", chargeId: ref });
    };
    await assert.rejects(billing.read(other), { code: "unavailable" });
    const firstReview = await billing.preview(person, "first", { kind: "buy", planId: "weekly" });
    assert.equal(firstReview.startsWhenPaid, true);
    assert.equal(firstReview.effectiveAt, null);
    const approvals = await Promise.all([billing.confirm(person, firstReview), billingPeer.confirm(person, firstReview)]);
    assert.deepEqual(approvals.map((x) => x.replay).sort(), [false, true]);
    assert.equal(await db.queryOne("SELECT period_starts_at FROM neo_billing_invoices WHERE id = $1", [approvals[0].invoiceId]).then((row) => row?.period_starts_at), null);
    await fake(approvals[0].invoiceId!, "initial", "2032-01-05T14:01:00Z");
    now = new Date("2032-01-08T14:00:00Z");
    const results = await Promise.all([billing.applyVerifiedServicePeriod("initial"), billingPeer.applyVerifiedServicePeriod("initial")]);
    assert.deepEqual(results.map((x) => x.outcome).sort(), ["activated", "replay"]);
    const firstWindow = results.find((x) => x.outcome === "activated")!;
    assert.equal(firstWindow.outcome === "activated" && firstWindow.endsAt, "2032-01-15T14:00:00.000Z");
    assert.equal((await billing.checkFunding(person, "monitor")).allowed, true);
    assert.equal((await billing.checkFunding(other, "monitor")).allowed, false);

    const renewed = await confirm(person, "second", { kind: "renew" });
    failures.set("first-attempt", { invoiceId: renewed.invoiceId!, attemptId: "synthetic-attempt" });
    assert.equal(await billing.recordVerifiedRenewalFailure("first-attempt"), true);
    assert.equal(await billingPeer.recordVerifiedRenewalFailure("first-attempt"), false);
    assert.equal((await billing.read(person)).payment, "failed");
    await fake(renewed.invoiceId!, "late-prepaid", "2032-01-16T14:00:00Z");
    now = new Date("2032-01-17T14:00:00Z");
    const afterExpiry = await billing.applyVerifiedServicePeriod("late-prepaid");
    assert.deepEqual(afterExpiry, { outcome: "activated", periodId: renewed.periodId,
      startsAt: "2032-01-17T14:00:00.000Z", endsAt: "2032-01-24T14:00:00.000Z" });

    const personalId = evidence.get("initial")!.personalOwnerId;
    await assert.rejects(db.execute(
      `INSERT INTO neo_billing_subscription_events
       (personal_owner_id,operation_key,kind,command_digest,plan_version_id,state,recorded_at)
       SELECT personal_owner_id,operation_key,kind,command_digest,plan_version_id,state,recorded_at
       FROM neo_billing_subscription_events WHERE personal_owner_id = $1 AND operation_key = 'first'`, [personalId],
    ), { code: "23505" });
    await assert.rejects(db.execute(
      `INSERT INTO neo_workspace_subscriptions
       (personal_owner_id,service_period_id,plan_version_id,status,period_starts_at,period_ends_at,updated_at)
       SELECT personal_owner_id,service_period_id,plan_version_id,status,period_starts_at,period_ends_at,updated_at
       FROM neo_workspace_subscriptions WHERE personal_owner_id = $1`, [personalId],
    ), { code: "23505" });
    await assert.rejects(db.execute(
      `INSERT INTO neo_billing_invoices
       (id,personal_owner_id,service_period_id,plan_version_id,amount_minor_units,currency,created_at,start_rule,valid_until)
       SELECT 'duplicate-slot',personal_owner_id,service_period_id,plan_version_id,amount_minor_units,currency,created_at,start_rule,valid_until
       FROM neo_billing_invoices WHERE id = $1`, [approvals[0].invoiceId],
    ), { code: "23505" });
    const insertReceipt = (eventId: string, ownerId: string | null) => db.execute(
      `INSERT INTO neo_billing_invoice_receipts
       (personal_owner_id,invoice_id,provider,event_id,amount_minor_units,currency,disposition,recorded_at)
       VALUES ($1,$2,'synthetic',$3,123,'NGN','matched',$4)`, [ownerId, approvals[0].invoiceId, eventId, now],
    );
    await insertReceipt("first-receipt", personalId);
    await assert.rejects(insertReceipt("second-receipt", personalId), { code: "23505" });
    await assert.rejects(db.execute(`INSERT INTO neo_billing_invoice_receipts
      (workspace_id,invoice_id,provider,event_id,amount_minor_units,currency,disposition,recorded_at)
      VALUES ($1,$2,'synthetic','wrong-owner',123,'NGN','matched',$3)`, [workspace.id, approvals[0].invoiceId, now]), { code: "23503" });

    const teamStart = await confirm(team, "team-buy", { kind: "buy", planId: "with-grace" });
    const undatedInvoice = await generateNeoDocument(db, { workspaceId: workspace.id, actorUserId: first.id }, {
      source: { kind: "invoice", invoiceId: teamStart.invoiceId! }, operationKey: "undated-invoice",
    });
    const document = await db.queryOne<{ html: string }>(
      "SELECT html FROM neo_generated_document_versions WHERE id = $1", [undatedInvoice.versionId],
    );
    assert.match(document!.html, /Starts when payment is confirmed, lasts 1 week/);
    assert.doesNotMatch(document!.html, /1970-01-01/);
    await fake(teamStart.invoiceId!, "team-start", now.toISOString());
    assert.equal((await billing.applyVerifiedServicePeriod("team-start")).outcome, "activated");
    await confirm(team, "team-pause", { kind: "pause", when: "now" });
    assert.equal((await legacy.readStatement(workspace.id, first.id))?.status, "paused");
    assert.equal(await hasNeoSandboxBilling(db, workspace.id, clock), true);
    assert.equal(await hasNeoSandboxBilling(db, workspace.id, clock, true), false);
    assert.deepEqual(await legacy.check(workspace.id, "messages"), { allowed: false, reason: "inactive_subscription", used: 0, limit: 1 });
    await assert.rejects(legacy.previewChange({
      actorUserId: first.id, workspaceId: workspace.id, operationId: "legacy-renew",
      transition: { kind: "renew", period: { startsAt: now.toISOString(), endsAt: "2032-01-25T14:00:00Z" } },
    }), { code: "conflict" });
    await assert.rejects(db.execute(
      "UPDATE neo_workspace_subscriptions SET period_ends_at = $2 WHERE workspace_id = $1",
      [workspace.id, "2032-01-25T14:00:00Z"],
    ), { code: "23514" });
    await confirm(team, "team-resume", { kind: "resume" });
    const teamRenewal = await confirm(team, "team-renew", { kind: "renew" });
    now = new Date("2032-01-23T14:00:00Z");
    let consent = true;
    const recipient = async () => consent ? { userId: first.id, binding: "synthetic-route" } : undefined;
    const reminders = await Promise.all([
      enqueuePrepaidBillingReminder(db, teamStart.periodId!, now, recipient),
      enqueuePrepaidBillingReminder(peer, teamStart.periodId!, now, recipient),
    ]);
    assert.deepEqual(reminders.sort(), ["queued", "replay"]);
    const command = await db.queryOne<{ canonical_payload_json: string }>(
      "SELECT canonical_payload_json FROM outbox_commands WHERE aggregate_id = $1", [teamStart.periodId],
    );
    consent = false;
    assert.deepEqual(await deliverPrepaidBillingReminder(db, JSON.parse(command!.canonical_payload_json), now, recipient,
      async () => assert.fail("A revoked recipient must not receive the reminder")), { outcome: "suppressed" });
    await fake(teamRenewal.invoiceId!, "grace-renewal", "2032-01-25T14:00:00Z");
    now = new Date("2032-01-25T15:00:00Z");
    assert.equal((await legacy.readStatement(workspace.id, first.id))?.status, "grace");
    assert.equal((await legacy.check(workspace.id, "messages")).allowed, false);
    const contiguous = await billing.applyVerifiedServicePeriod("grace-renewal");
    assert.deepEqual(contiguous, { outcome: "activated", periodId: teamRenewal.periodId,
      startsAt: "2032-01-24T14:00:00.000Z", endsAt: "2032-01-31T14:00:00.000Z" });

    assert.equal(await recordBillingPeriodExpiry(db, renewed.periodId!, now), true);
    assert.equal(await recordBillingPeriodExpiry(peer, renewed.periodId!, now), false);
    const nextRenewal = await confirm(team, "team-next", { kind: "renew" });
    await fake(nextRenewal.invoiceId!, "cancelled-renewal", now.toISOString());
    const cancellation = await billing.preview(team, "team-cancel", { kind: "cancel", when: "period_end" });
    let verification: ReturnType<typeof billingPeer.applyVerifiedServicePeriod> | undefined;
    await db.transaction(async (tx) => {
      await createNeoServiceBilling(tx, options).confirm(team, cancellation);
      verification = billingPeer.applyVerifiedServicePeriod("cancelled-renewal");
    });
    assert.deepEqual(await verification, { outcome: "reconcile", reason: "fenced" });
    assert.equal((await billing.read(team)).payment, "received_under_review");
    await assert.rejects(billing.preview(team, "team-repay", { kind: "renew" }), { code: "conflict" });
    await erasePersonalServiceBilling(db, first.id, now.toISOString());
    await erasePersonalServiceBilling(db, first.id, now.toISOString());
    await assert.rejects(billing.read(person), { code: "unavailable" });
    await assert.rejects(billing.preview(person, "restart-after-erasure", { kind: "buy", planId: "weekly" }), { code: "unavailable" });
    assert.equal((await billing.checkFunding(team, "monitor")).allowed, true);
    assert.ok(await db.queryOne("SELECT 1 FROM neo_billing_invoice_receipts WHERE invoice_id = $1", [approvals[0].invoiceId]));

    await confirm(other, "trial-start", { kind: "trial", planId: "trial" });
    assert.equal((await billing.read(other)).access, "trial");
    assert.equal((await billing.checkFunding(other, "monitor")).allowed, false);
    now = new Date("2032-01-25T16:00:00Z");
    assert.equal((await billing.read(other)).access, "expired");
    await assert.rejects(billing.preview(other, "unbound-task", { kind: "buy", planId: "one-off" }), { code: "conflict" });
    const oneOff = await confirm(other, "one-off-buy", { kind: "buy", planId: "one-off", taskRef: "synthetic-task" });
    await fake(oneOff.invoiceId!, "one-off-start", now.toISOString());
    assert.equal((await billing.applyVerifiedServicePeriod("one-off-start")).outcome, "activated");
    assert.equal((await billing.checkFunding(other, "monitor", "synthetic-task")).allowed, true);
    assert.equal((await billing.checkFunding(other, "monitor", "different-task")).allowed, false);
    await assert.rejects(billing.preview(other, "repeat-one-off", { kind: "renew" }), { code: "conflict" });
    const upgrade = await confirm(other, "monthly-upgrade", { kind: "upgrade", planId: "monthly" });
    await fake(upgrade.invoiceId!, "upgrade", now.toISOString());
    now = new Date("2032-01-27T16:00:00Z");
    await assert.rejects(db.transaction(async (tx) => {
      assert.equal((await createNeoServiceBilling(tx, options).applyVerifiedServicePeriod("upgrade")).outcome, "activated");
      throw new Error("synthetic allocation failure");
    }), /synthetic allocation failure/);
    assert.deepEqual(await billing.applyVerifiedServicePeriod("upgrade"), { outcome: "activated", periodId: upgrade.periodId,
      startsAt: "2032-01-27T16:00:00.000Z", endsAt: "2032-02-27T16:00:00.000Z" });
    const downgrade = await confirm(other, "prepaid-downgrade", { kind: "downgrade", planId: "prepaid" });
    await fake(downgrade.invoiceId!, "downgrade", now.toISOString());
    now = new Date("2032-02-28T16:00:00Z");
    assert.deepEqual(await billing.applyVerifiedServicePeriod("downgrade"), { outcome: "activated", periodId: downgrade.periodId,
      startsAt: "2032-02-27T16:00:00.000Z", endsAt: "2032-02-29T16:00:00.000Z" });
    const afterValidity = await confirm(other, "expired-invoice", { kind: "renew" });
    await fake(afterValidity.invoiceId!, "outside-validity", "2032-03-20T16:00:00Z");
    now = new Date("2032-03-20T17:00:00Z");
    assert.deepEqual(await billing.applyVerifiedServicePeriod("outside-validity"),
      { outcome: "reconcile", reason: "collection_outside_validity" });
    assert.equal((await billing.read(other)).payment, "received_under_review");
    assert.equal((await billing.checkFunding(other, "monitor")).allowed, false);
  } finally {
    await peer?.close();
    await db.close();
  }
});
