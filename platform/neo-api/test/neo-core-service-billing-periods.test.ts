import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { copyFileSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";

import { createUser } from "../src/commerce/commerce";
import { billingBoundary } from "../src/neo-core/billing-period-calendar";
import { generateNeoDocument } from "../src/neo-core/documents";
import { createNeoServiceBilling, deliverPrepaidBillingReminder, enqueuePrepaidBillingReminder, erasePersonalServiceBilling, recordBillingPeriodExpiry, type BillingOwner, type VerifiedBillingPayment } from "../src/neo-core/service-billing-periods";
import { createNeoWorkspaceBilling, hasNeoSandboxBilling } from "../src/neo-core/workspace-billing";
import { acceptNeoWorkspaceInvitation, createNeoWorkspaceInvitation } from "../src/neo-core/membership";

import { createNeoWorkspace } from "../src/neo-core/workspaces";
import { openDatabase, openTestDatabase, runMigrations, testPostgresDatabaseUrl } from "../src/shared/db";

test("calendar periods keep the original anchor and resolve DST consistently", () => {
  const monthly = { duration: { unit: "month", count: 1 } as const, timeZone: "Africa/Lagos" };
  const anchor = new Date("2032-01-31T13:00:00Z");
  assert.equal(billingBoundary(anchor, 1, monthly).toISOString(), "2032-02-29T13:00:00.000Z");
  assert.equal(billingBoundary(anchor, 2, monthly).toISOString(), "2032-03-31T13:00:00.000Z");
  const weekly = { duration: { unit: "week", count: 1 } as const, timeZone: "America/New_York" };
  assert.equal(billingBoundary(new Date("2032-03-07T07:30:00Z"), 1, weekly).toISOString(), "2032-03-14T07:30:00.000Z");
  assert.equal(billingBoundary(new Date("2032-10-31T05:30:00Z"), 1, weekly).toISOString(), "2032-11-07T05:30:00.000Z");
});

test("migration 180 preserves populated billing records on upgrade and a second run", async () => {
  const db = openTestDatabase();
  const priorMigrations = mkdtempSync(join(tmpdir(), "neo-billing-before-180-"));
  try {
    const migrations = resolve(import.meta.dirname, "../db/migrations");
    for (const name of readdirSync(migrations).filter((file) => file.endsWith(".sql") && file < "180_")) {
      copyFileSync(join(migrations, name), join(priorMigrations, name));
    }
    await runMigrations(db, priorMigrations);
    const user = await createUser(db, { phoneNumber: "+2348053000180", name: "Synthetic migration owner", roles: ["merchant_owner"] });
    const workspace = await createNeoWorkspace(db, { actorUserId: user.id, name: "Synthetic migration workspace", environment: "test" });
    await db.execute("INSERT INTO neo_billing_plan_versions (id,plan_key,version,display_name,limits) VALUES ('prior','prior',1,'Prior plan','{}')");
    await db.execute(`INSERT INTO neo_workspace_subscriptions
      (workspace_id,plan_version_id,status,period_starts_at,period_ends_at,updated_at)
      VALUES ($1,'prior','active',TIMESTAMPTZ '2031-01-01 00:00Z',TIMESTAMPTZ '2031-01-02 00:00Z',TIMESTAMPTZ '2031-01-01 00:00Z')`, [workspace.id]);
    await db.execute(`INSERT INTO neo_billing_invoices
      (id,workspace_id,plan_version_id,period_starts_at,period_ends_at,amount_minor_units,currency,created_at)
      SELECT 'prior-' || n,$1,'prior',day,day + INTERVAL '1 day',123,'NGN',day
      FROM generate_series(1,12) n CROSS JOIN LATERAL (SELECT TIMESTAMPTZ '2031-01-01 00:00Z' + n * INTERVAL '1 day' AS day) d`,
    [workspace.id]);
    await db.execute(`INSERT INTO neo_billing_invoice_receipts
      (workspace_id,invoice_id,provider,event_id,amount_minor_units,currency,disposition,recorded_at)
      SELECT workspace_id,id,'fixture',id,amount_minor_units,currency,'matched',created_at FROM neo_billing_invoices`);
    await db.execute(`INSERT INTO neo_billing_subscription_events
      (workspace_id,operation_key,kind,command_digest,plan_version_id,state,recorded_at)
      SELECT workspace_id,id,'renew',repeat('a',64),plan_version_id,'{}',created_at FROM neo_billing_invoices`);
    const snapshot = () => db.queryOne(`SELECT
      (SELECT to_jsonb(u)-'personal_billing_erased_at' FROM users u WHERE id = $1) AS owner,
      (SELECT to_jsonb(s)-ARRAY['personal_owner_id','service_period_id'] FROM neo_workspace_subscriptions s) AS subscription,
      (SELECT jsonb_agg(to_jsonb(i)-ARRAY['personal_owner_id','service_period_id','start_rule','valid_until'] ORDER BY id) FROM neo_billing_invoices i) AS invoices,
      (SELECT jsonb_agg(to_jsonb(r)-'personal_owner_id' ORDER BY provider,event_id) FROM neo_billing_invoice_receipts r) AS receipts,
      (SELECT jsonb_agg(to_jsonb(e)-'personal_owner_id' ORDER BY recorded_sequence) FROM neo_billing_subscription_events e) AS events`, [user.id]);
    const before = await snapshot();
    assert.ok(before?.subscription);
    for (const field of ["invoices", "receipts", "events"] as const) assert.equal((before[field] as unknown[]).length, 12);
    await runMigrations(db);
    assert.deepEqual(await snapshot(), before);
    await runMigrations(db);
    assert.deepEqual(await snapshot(), before);
    assert.equal((await db.queryOne("SELECT count(*)::integer AS count FROM schema_migrations WHERE id = '180_neo_billing_periods.sql'"))?.count, 1);
    assert.equal(await db.queryOne("SELECT 1 FROM neo_open_billing_payment_reviews LIMIT 1"), undefined);
  } finally {
    rmSync(priorMigrations, { recursive: true, force: true });
    await db.close();
  }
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
    const paymentBinding = { environment: "test" as const, provider: "synthetic", account: "billing-tests", recipient: "synthetic-recipient" };
    const options = { clock, paymentBinding,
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
        ...paymentBinding, chargeId: ref });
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
    await assert.rejects(billing.preview(person, "repeat-unpaid-renewal", { kind: "renew" }), { code: "conflict" });
    assert.equal((await billing.read(person)).pendingOrder?.invoiceId, renewed.invoiceId);
    failures.set("first-attempt", { invoiceId: renewed.invoiceId!, attemptId: "synthetic-attempt" });
    assert.equal(await billing.recordVerifiedRenewalFailure("first-attempt"), true);
    assert.equal(await billingPeer.recordVerifiedRenewalFailure("first-attempt"), false);
    assert.equal((await billing.read(person)).pendingOrder?.payment, "failed");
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
    await assert.rejects(billing.preview(team, "upgrade-while-paused", { kind: "upgrade", planId: "with-grace" }), /already stopped/);
    await assert.rejects(billing.preview(team, "later-pause", { kind: "pause", when: "period_end" }), { code: "conflict" });
    assert.equal((await legacy.readStatement(workspace.id, first.id))?.status, "paused");
    assert.equal(await hasNeoSandboxBilling(db, workspace.id, clock), true);
    assert.deepEqual(await legacy.check(workspace.id, "messages"), { allowed: false, reason: "inactive_subscription", used: 0, limit: 1 });
    await assert.rejects(legacy.previewChange({
      actorUserId: first.id, workspaceId: workspace.id, operationId: "legacy-renew",
      transition: { kind: "renew", period: { startsAt: now.toISOString(), endsAt: "2032-01-25T14:00:00Z" } },
    }), { code: "conflict", message: "Use the service period billing flow for this subscription." });
    await assert.rejects(db.execute(
      "UPDATE neo_workspace_subscriptions SET period_ends_at = $2 WHERE workspace_id = $1",
      [workspace.id, "2032-01-25T14:00:00Z"],
    ), { code: "23514" });
    await assert.rejects(db.execute(
      "UPDATE neo_workspace_subscriptions SET updated_at = updated_at + interval '1 second' WHERE workspace_id = $1", [workspace.id],
    ), { code: "23514" });
    await assert.rejects(db.execute(
      "UPDATE neo_billing_service_periods SET ends_at = ends_at + interval '1 day' WHERE id = $1", [teamStart.periodId],
    ), { code: "23514" });
    await confirm(team, "team-resume", { kind: "resume" });
    const teamRenewal = await confirm(team, "team-renew", { kind: "renew" });
    now = new Date("2032-01-23T14:00:00Z");
    assert.equal(await enqueuePrepaidBillingReminder(db, renewed.periodId!, now,
      async () => ({ userId: first.id, binding: "synthetic-personal-route" })), "queued");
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
    assert.equal((await billing.read(team)).paymentReviews[0]?.status, "received_under_review");
    await assert.rejects(billing.preview(team, "team-repay", { kind: "renew" }), { code: "conflict" });
    const personalPending = await confirm(person, "personal-pending", { kind: "renew" });
    await fake(personalPending.invoiceId!, "personal-in-flight", now.toISOString());
    let afterErasure: ReturnType<typeof billingPeer.applyVerifiedServicePeriod> | undefined;
    await db.transaction(async (tx) => {
      await erasePersonalServiceBilling(tx, first.id, now.toISOString());
      afterErasure = billingPeer.applyVerifiedServicePeriod("personal-in-flight");
    });
    await erasePersonalServiceBilling(db, first.id, now.toISOString());
    assert.deepEqual(await afterErasure, { outcome: "reconcile", reason: "fenced" });
    assert.ok((await db.queryOne("SELECT revoked_at FROM neo_billing_service_periods WHERE id = $1", [personalPending.periodId]))?.revoked_at);
    assert.ok((await db.queryOne("SELECT cancelled_at FROM neo_billing_service_periods WHERE id = $1", [renewed.periodId]))?.cancelled_at);
    assert.deepEqual(await db.queryOne(
      "SELECT status, canonical_payload_json FROM outbox_commands WHERE aggregate_id = $1", [renewed.periodId],
    ), { status: "cancelled", canonical_payload_json: "{}" });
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
    assert.equal((await billing.read(other)).paymentReviews[0]?.status, "received_under_review");
    assert.equal((await billing.checkFunding(other, "monitor")).allowed, false);
    assert.equal((await billing.preview(other, "replace-expired-reviewed-invoice", { kind: "renew" })).effectiveAt, null);
    await erasePersonalServiceBilling(db, second.id, now.toISOString());
    assert.equal((await db.queryOne("SELECT task_ref FROM neo_billing_service_periods WHERE id = $1", [oneOff.periodId]))?.task_ref, null);
  } finally {
    await peer?.close();
    await db.close();
  }
});

test("review regressions keep every verified charge traceable, and isolate payment reviews from paid service", async () => {
  const url = testPostgresDatabaseUrl();
  const schema = `test_billing_reviews_${randomUUID().replaceAll("-", "")}`;
  const db = openDatabase(url, { schema });
  let peer: ReturnType<typeof openDatabase> | undefined;
  try {
    await runMigrations(db);
    peer = openDatabase(url, { schema, dropSchemaOnClose: false });
    const baseline = new Date(Date.now() - 120_000);
    let now = baseline;
    const day = 86_400_000;
    const at = (days: number) => new Date(baseline.getTime() + days * day);
    const binding = { environment: "test", provider: "synthetic", account: "mock-account", recipient: "mock-recipient" } as const;
    const evidence = new Map<string, VerifiedBillingPayment>();
    const options = { clock: () => now, paymentBinding: binding,
      lookupVerifiedPayment: async (_db: unknown, ref: string) => evidence.get(ref) };
    const billing = createNeoServiceBilling(db, options);
    const worker = createNeoServiceBilling(peer, options);
    const terms = { kind: "weekly", audience: "both", duration: { unit: "week", count: 1 }, timeZone: "Africa/Lagos",
      capabilities: ["monitor"], renewal: "prepaid", refundPolicy: "synthetic", checkoutHours: 24 * 30, reminderHours: 24 };
    for (const [id, amount, plan] of [
      ["weekly", 123, terms],
      ["short-checkout", 123, { ...terms, checkoutHours: 1 }],
      ["trial", 0, { ...terms, kind: "trial", renewal: "none", duration: { unit: "day", count: 1 } }],
      ["long-grace", 123, { ...terms, kind: "prepaid", graceHours: 96, duration: { unit: "day", count: 1 } }],
    ] as const) {
      await db.execute(
        `INSERT INTO neo_billing_plan_versions (id,plan_key,version,display_name,limits,amount_minor_units,currency,lifecycle_terms)
         VALUES ($1,$1,1,'Synthetic plan','{"messages":100,"storage_bytes":1000000}',$2,'NGN',$3)`,
        [id, amount, JSON.stringify(plan)],
      );
    }
    let userIndex = 0;
    const makeUser = () => createUser(db, {
      phoneNumber: `+234805310${String(++userIndex).padStart(4, "0")}`, name: "Synthetic owner", roles: ["merchant_owner"],
    });
    const person = async () => ({ kind: "person", userId: (await makeUser()).id } as const);
    const confirm = async (owner: BillingOwner, id: string, action: Parameters<typeof billing.preview>[2]) =>
      billing.confirm(owner, await billing.preview(owner, id, action));
    const submit = async (invoiceId: string, ref: string, overrides: Partial<VerifiedBillingPayment> = {}, verifier = worker) => {
      const i = (await db.queryOne<{ workspace_id: string | null; personal_owner_id: string | null }>(
        "SELECT workspace_id, personal_owner_id FROM neo_billing_invoices WHERE id = $1", [invoiceId],
      ))!;
      evidence.set(ref, { ...binding, invoiceId, workspaceId: i.workspace_id, personalOwnerId: i.personal_owner_id,
        chargeId: ref, amountMinorUnits: 123, currency: "NGN", collectedAt: now.toISOString(), ...overrides });
      return await verifier.applyVerifiedServicePeriod(ref);
    };

    // F1 and the retry: neither trial cancellation rule may move an existing stop date later.
    for (const when of ["now", "period_end"] as const) {
      now = baseline;
      const owner = await person();
      await confirm(owner, "trial", { kind: "trial", planId: "trial" });
      await confirm(owner, "cancel-trial", { kind: "cancel", when });
      now = at(2);
      const purchase = await confirm(owner, "purchase", { kind: "buy", planId: "weekly" });
      const ref = `trial-replacement-${when}`;
      assert.equal((await submit(purchase.invoiceId!, ref)).outcome, "activated");
      assert.equal((await billing.applyVerifiedServicePeriod(ref)).outcome, "replay");
      assert.equal((await billing.read(owner)).access, "active");
    }

    now = baseline;
    const teamUser = await makeUser();
    const nonManager = await makeUser();
    const workspace = await createNeoWorkspace(db, { actorUserId: teamUser.id, name: "Synthetic team", environment: "test" });
    const team = { kind: "workspace", workspaceId: workspace.id, actorUserId: teamUser.id } as const;
    const invitation = await createNeoWorkspaceInvitation(db, {
      workspaceId: workspace.id, actorUserId: teamUser.id, invitedPhoneNumber: nonManager.phoneNumber,
      roleKey: "reviewer", now: now.toISOString(), expiresAt: at(2).toISOString(),
    });
    await acceptNeoWorkspaceInvitation(db, { actorUserId: nonManager.id, token: invitation.token, now: now.toISOString() });
    const order = await confirm(team, "purchase", { kind: "buy", planId: "weekly" });
    await assert.rejects(billing.preview(team, "repeat-unpaid-buy", { kind: "buy", planId: "weekly" }), { code: "conflict" });
    assert.equal((await billing.read(team)).pendingOrder?.invoiceId, order.invoiceId);
    assert.equal((await billing.read(team)).access, "none");
    await assert.rejects(billing.read({ ...team, actorUserId: nonManager.id }), { code: "unavailable" });

    assert.deepEqual(await submit(order.invoiceId!, "wrong-account-only", { account: "elsewhere" }),
      { outcome: "reconcile", reason: "payment_binding_mismatch" });
    assert.equal((await billing.read(team)).pendingOrder?.payment, "received_under_review");
    assert.deepEqual(await db.queryOne("SELECT blocks_payment FROM neo_open_billing_payment_reviews WHERE invoice_id = $1", [order.invoiceId]),
      { blocks_payment: false });
    evidence.set("workspace-environment", {
      ...binding, environment: "local", workspaceId: workspace.id, personalOwnerId: null, invoiceId: order.invoiceId!,
      chargeId: "workspace-environment", amountMinorUnits: 123, currency: "NGN", collectedAt: now.toISOString(),
    });
    assert.deepEqual(await createNeoServiceBilling(peer, { ...options, paymentBinding: { ...binding, environment: "local" } })
      .applyVerifiedServicePeriod("workspace-environment"), { outcome: "reconcile", reason: "environment_mismatch" });

    // F3/F6: every otherwise valid receipt below differs in one binding or money field.
    const refusals = [
      ["amount", { amountMinorUnits: 124 }, "amount_mismatch"],
      ["currency", { currency: "USD" }, "currency_mismatch"],
      ["environment", { environment: "local" }, "environment_mismatch"],
      ["owner", { workspaceId: "other-workspace" }, "owner_mismatch"],
      ["provider", { provider: "other-provider" }, "payment_binding_mismatch"],
      ["account", { account: "other-account" }, "payment_binding_mismatch"],
      ["recipient", { recipient: "other-recipient" }, "payment_binding_mismatch"],
      ["early-skew", { collectedAt: new Date(now.getTime() - 5_001).toISOString() }, "collection_outside_validity"],
      ["future-skew", { collectedAt: new Date(now.getTime() + 5_001).toISOString() }, "collection_outside_validity"],
    ] as const;
    for (const [ref, change, reason] of refusals) {
      assert.deepEqual(await submit(order.invoiceId!, ref, change), { outcome: "reconcile", reason });
      assert.deepEqual(await billing.applyVerifiedServicePeriod(ref), { outcome: "reconcile", reason });
      const review = await db.queryOne<{ reference: string }>(
        `SELECT state->>'evidenceReference' AS reference FROM neo_billing_subscription_events
         WHERE kind = 'payment_review' AND state->>'chargeId' = $1`, [ref],
      );
      assert.equal(review?.reference, ref);
    }
    await assert.rejects(billing.preview(team, "duplicate-during-review", { kind: "buy", planId: "weekly" }), { code: "conflict" });
    const invoiceSource = { kind: "invoice", invoiceId: order.invoiceId! } as const;
    const underReviewDoc = await generateNeoDocument(db, team, { source: invoiceSource, operationKey: "reviewed-invoice" });
    const reviewedHtml = (await db.queryOne<{ html: string }>("SELECT html FROM neo_generated_document_versions WHERE id = $1",
      [underReviewDoc.versionId]))!.html;
    assert.match(reviewedHtml, /Payment received\. This invoice is under review\./);
    assert.doesNotMatch(reviewedHtml, /Payment valid before/);
    await db.execute(
      `INSERT INTO neo_billing_subscription_events
       (workspace_id,operation_key,kind,command_digest,plan_version_id,state,recorded_at)
       SELECT e.workspace_id, 'resolve-' || e.operation_key, 'payment_review_resolved', e.command_digest,
         e.plan_version_id, jsonb_build_object('reviewOperationId', e.operation_key), $2
       FROM neo_billing_subscription_events e JOIN neo_open_billing_payment_reviews r ON r.operation_key = e.operation_key
         AND r.workspace_id = e.workspace_id WHERE r.invoice_id = $1 AND e.kind = 'payment_review'`,
      [order.invoiceId, now],
    );
    assert.equal((await billing.read(team)).paymentReviews[0]?.status, "received_review_closed");
    assert.equal((await billing.read(team)).pendingOrder?.payment, "received_review_closed");
    assert.equal((await billing.preview(team, "replacement-after-resolution", { kind: "buy", planId: "weekly" })).planId, "weekly");
    const resolvedDoc = await generateNeoDocument(db, team, { source: invoiceSource, operationKey: "resolved-invoice", regenerateFrom: 1 });
    assert.match((await db.queryOne<{ html: string }>("SELECT html FROM neo_generated_document_versions WHERE id = $1", [resolvedDoc.versionId]))!.html,
      /Payment received\. Review closed for this invoice\./);
    assert.equal((await submit(order.invoiceId!, "team-charge", {
      collectedAt: new Date(now.getTime() - 5_000).toISOString(),
    })).outcome, "activated");
    const unconfiguredWorker = createNeoServiceBilling(db, { ...options, paymentBinding: undefined });
    assert.equal((await unconfiguredWorker.applyVerifiedServicePeriod("team-charge")).outcome, "replay");
    for (const [reason, change] of [["amount_mismatch", { amountMinorUnits: 124 }], ["currency_mismatch", { currency: "USD" }]] as const) {
      assert.deepEqual(await submit(order.invoiceId!, `used-${reason}`, { chargeId: "team-charge", ...change }),
        { outcome: "refused", reason });
    }
    assert.equal(await db.queryOne("SELECT 1 FROM neo_billing_received_payment_reviews WHERE charge_id = 'team-charge'"), undefined);

    const next = await billing.preview(team, "renew", { kind: "renew" });
    assert.deepEqual(await submit(order.invoiceId!, "extra-charge"), { outcome: "reconcile", reason: "charge_already_allocated" });
    for (const view of ["neo_open_billing_payment_reviews", "neo_billing_received_payment_reviews"]) {
      assert.deepEqual(await db.queryOne(
        `SELECT invoice_id, blocks_payment FROM ${view} WHERE charge_id = 'extra-charge'`,
      ), { invoice_id: order.invoiceId, blocks_payment: false });
    }
    assert.equal((await billing.read(team)).access, "active");
    assert.equal((await createNeoWorkspaceBilling(db, { clock: options.clock }).readStatement(workspace.id, teamUser.id))?.invoice?.paid, true);
    const doc = await generateNeoDocument(db, team, { source: invoiceSource, operationKey: "paid-invoice", regenerateFrom: 2 });
    const html = await db.queryOne<{ html: string }>("SELECT html FROM neo_generated_document_versions WHERE id = $1", [doc.versionId]);
    assert.match(html!.html, /<dt>Payment status at generation<\/dt><dd>Paid<\/dd>/);
    assert.match(html!.html, /An extra payment is under review\./);
    const renewal = await billing.confirm(team, next);
    await assert.rejects(billing.preview(team, "repeat-pending-renewal", { kind: "renew" }), { code: "conflict" });
    assert.equal((await billing.read(team)).pendingOrder?.invoiceId, renewal.invoiceId);
    const teamStatus = await billing.read(team);
    assert.equal(teamStatus.pendingOrder?.invoiceId, renewal.invoiceId);
    assert.equal(teamStatus.pendingOrder?.payment, "pending");
    assert.equal(teamStatus.endsAt, at(7).toISOString());
    assert.ok(teamStatus.paymentReviews.some((review) => review.invoiceId === order.invoiceId && review.status === "received_review_closed"));
    assert.deepEqual(teamStatus.paymentReviews.find((review) => review.chargeId === "extra-charge"), {
      invoiceId: order.invoiceId, chargeId: "extra-charge", amountMinorUnits: 123, currency: "NGN",
      canWithdrawPayment: false, status: "received_under_review", message: "An extra payment is under review.",
    });

    const other = await person();
    const unrelated = await confirm(other, "purchase", { kind: "buy", planId: "weekly" });
    assert.deepEqual(await submit(unrelated.invoiceId!, "personal-wrong-environment", { environment: "local" }),
      { outcome: "reconcile", reason: "environment_mismatch" });
    assert.deepEqual(await submit(unrelated.invoiceId!, "reused-charge", { chargeId: "team-charge" }),
      { outcome: "reconcile", reason: "charge_already_allocated" });
    assert.equal((await submit(unrelated.invoiceId!, "future-clock-edge", {
      collectedAt: new Date(now.getTime() + 5_000).toISOString(),
    })).outcome, "activated");
    assert.deepEqual((await billing.read(other)).paymentReviews.map(({ invoiceId }) => invoiceId), [unrelated.invoiceId]);

    now = at(6);
    const recipient = async () => ({ userId: teamUser.id, binding: "current-route" });
    evidence.set("renewal-unconfigured", {
      ...binding, invoiceId: renewal.invoiceId!, workspaceId: workspace.id, personalOwnerId: null,
      chargeId: "renewal-unconfigured", amountMinorUnits: 123, currency: "NGN", collectedAt: now.toISOString(),
    });
    assert.deepEqual(await unconfiguredWorker.applyVerifiedServicePeriod("renewal-unconfigured"),
      { outcome: "reconcile", reason: "payment_binding_unconfigured" });
    assert.equal(await enqueuePrepaidBillingReminder(db, order.periodId!, now, recipient), "not_due");
    assert.equal(await db.queryOne(
      "SELECT 1 FROM outbox_commands WHERE aggregate_id = $1 AND command_type = 'neo_billing_prepaid_reminder'", [order.periodId],
    ), undefined);
    await db.execute(
      `INSERT INTO neo_billing_subscription_events
       (workspace_id,operation_key,kind,command_digest,plan_version_id,state,recorded_at)
       SELECT e.workspace_id,'resolve-unconfigured','payment_review_resolved',e.command_digest,e.plan_version_id,
         jsonb_build_object('reviewOperationId',e.operation_key),$2
       FROM neo_billing_subscription_events e
       WHERE e.workspace_id = $1 AND e.kind = 'payment_review' AND e.state->>'chargeId' = 'renewal-unconfigured'`,
      [workspace.id, now],
    );
    evidence.set("allocated-charge-on-renewal", { ...evidence.get("team-charge")!, invoiceId: renewal.invoiceId! });
    assert.deepEqual(await unconfiguredWorker.applyVerifiedServicePeriod("allocated-charge-on-renewal"),
      { outcome: "reconcile", reason: "charge_already_allocated" });
    assert.equal(await db.queryOne(
      "SELECT 1 FROM neo_billing_received_payment_reviews WHERE invoice_id = $1 AND charge_id = 'team-charge'", [renewal.invoiceId],
    ), undefined);
    assert.equal(await enqueuePrepaidBillingReminder(db, order.periodId!, now, recipient), "queued");
    const payload = { periodId: order.periodId!, recipientUserId: teamUser.id, binding: "current-route" };
    assert.deepEqual(await deliverPrepaidBillingReminder(db, payload, now,
      async () => ({ userId: teamUser.id, binding: "changed-route" }), async () => assert.fail("New bindings require a new consent check")),
    { outcome: "suppressed" });
    await assert.rejects(db.transaction((tx) => deliverPrepaidBillingReminder(tx, payload, now, recipient,
      async () => assert.fail("A nested transaction must not dispatch"))), /requires a committed transaction/);
    assert.deepEqual(await deliverPrepaidBillingReminder(db, payload, now, recipient, async (_target, _key, timeoutMs) => {
      assert.equal(timeoutMs, 10_000);
      return await peer!.transaction(async (tx) => {
        assert.ok(await tx.queryOne("SELECT 1 FROM neo_billing_subscription_events WHERE kind = 'renewal_reminder_dispatch' AND state->>'periodId' = $1", [payload.periodId]));
        await tx.execute("SET LOCAL lock_timeout = '500ms'");
        await tx.execute("UPDATE users SET updated_at = updated_at WHERE id = $1", [teamUser.id]);
        return "mock-sent";
      });
    }), { outcome: "dispatched", result: "mock-sent" });
    const failureWorker = createNeoServiceBilling(peer, { ...options,
      lookupFailedRenewal: async () => ({ invoiceId: renewal.invoiceId!, attemptId: "synthetic-failure" }),
    });
    assert.equal(await failureWorker.recordVerifiedRenewalFailure("synthetic-failure"), true);
    assert.equal((await billing.read(team)).pendingOrder?.payment, "received_review_closed");
    assert.deepEqual(await submit(renewal.invoiceId!, "reviewed-renewal", { amountMinorUnits: 124 }),
      { outcome: "reconcile", reason: "amount_mismatch" });
    assert.equal((await billing.read(team)).pendingOrder?.payment, "received_under_review");
    assert.deepEqual(await deliverPrepaidBillingReminder(db, payload, now, recipient, async () => assert.fail("Renewal under review")),
      { outcome: "suppressed" });
    await assert.rejects(billing.preview(team, "new-renewal", { kind: "renew" }), { code: "conflict" });

    // The approved upgrade fences an unpaid renewal without stopping the current funded period.
    const upgrade = await confirm(team, "upgrade", { kind: "upgrade", planId: "weekly" });
    assert.equal((await billing.read(team)).access, "active");
    assert.deepEqual(await submit(renewal.invoiceId!, "old-renewal"), { outcome: "reconcile", reason: "fenced" });
    assert.equal((await submit(upgrade.invoiceId!, "upgrade-charge")).outcome, "activated");

    const paidNext = await confirm(team, "future-renewal", { kind: "renew" });
    assert.equal((await submit(paidNext.invoiceId!, "future-funded")).outcome, "activated");
    await assert.rejects(billing.preview(team, "upgrade-with-successor", { kind: "upgrade", planId: "weekly" }), { code: "conflict" });
    await assert.rejects(db.execute(
      `INSERT INTO neo_billing_service_periods (id,workspace_id,plan_version_id,predecessor_id,purpose)
       SELECT 'duplicate-renewal',workspace_id,plan_version_id,predecessor_id,purpose
       FROM neo_billing_service_periods WHERE id = $1`, [paidNext.periodId],
    ), { code: "23505" });
    await confirm(team, "abandon-successor", { kind: "cancel", when: "now" });
    assert.equal((await billing.read(team)).endsAt, now.toISOString());
    assert.equal((await billing.read(team)).access, "cancelled");
    await assert.rejects(billing.preview(team, "upgrade-stopped", { kind: "upgrade", planId: "weekly" }),
      /Your service has already stopped/);
    assert.ok(await db.queryOne(
      "SELECT 1 FROM neo_billing_subscription_events WHERE kind = 'paid_period_stopped' AND state->>'periodId' = $1", [paidNext.periodId],
    ));

    now = at(9);
    const lapse = await billing.preview(other, "after-lapse", { kind: "renew" });
    assert.equal(lapse.effectiveAt, null);
    assert.equal(lapse.startsWhenPaid, true);
    const unpaid = await billing.confirm(other, lapse);
    const dates = await db.queryOne("SELECT start_rule, period_starts_at, period_ends_at FROM neo_billing_invoices WHERE id = $1", [unpaid.invoiceId]);
    assert.deepEqual(dates, { start_rule: "activation", period_starts_at: null, period_ends_at: null });
    const cancelOnlyOrder = await billing.preview(other, "cancel-pending", { kind: "cancel", when: "now" });
    assert.match(cancelOnlyOrder.effect, /Stop future payment on the pending order\./);
    assert.equal(cancelOnlyOrder.closingInvoiceId, unpaid.invoiceId);
    assert.equal((await billing.confirm(other, cancelOnlyOrder)).periodId, unpaid.periodId);
    assert.deepEqual(await submit(unpaid.invoiceId!, "paid-after-cancel"), { outcome: "reconcile", reason: "fenced" });
    const replacement = await confirm(other, "other-purchase", { kind: "buy", planId: "weekly" });
    assert.equal((await submit(replacement.invoiceId!, "new-after-lapse")).outcome, "activated");

    // A paid renewal already past its entire quoted window starts now for a full term.
    const delayed = await confirm(other, "delayed-renewal", { kind: "renew" });
    const collection = now.toISOString();
    now = at(23);
    assert.deepEqual(await submit(delayed.invoiceId!, "delayed-funding", { collectedAt: collection }),
      { outcome: "activated", periodId: delayed.periodId, startsAt: now.toISOString(), endsAt: at(30).toISOString() });

    // Pause the predecessor without revoking the pending invoice to isolate the predecessor fence.
    const pendingRenewal = await confirm(other, "isolated-renewal", { kind: "renew" });
    await db.execute("UPDATE neo_billing_service_periods SET paused_at = $2 WHERE id = $1", [delayed.periodId, now]);
    assert.deepEqual(await submit(pendingRenewal.invoiceId!, "paused-predecessor"), { outcome: "reconcile", reason: "fenced" });

    const legacyWorkspace = await createNeoWorkspace(db, { actorUserId: teamUser.id, name: "Synthetic legacy team", environment: "test" });
    const legacyOwner = { ...team, workspaceId: legacyWorkspace.id };
    const staged = await confirm(legacyOwner, "future-purchase", { kind: "buy", planId: "weekly" });
    await db.execute(
      "INSERT INTO neo_billing_plan_versions (id,plan_key,version,display_name,limits) VALUES ('legacy','legacy',1,'Legacy','{}')",
    );
    const legacy = createNeoWorkspaceBilling(db, { clock: options.clock });
    const legacyChange = {
      ...legacyOwner, operationId: "legacy-start", transition: { kind: "activate" as const, planVersionId: "legacy",
        period: { startsAt: now.toISOString(), endsAt: at(26).toISOString() } },
    };
    const legacyReview = await legacy.previewChange(legacyChange);
    await legacy.change({ ...legacyChange, expectedDigest: legacyReview.expectedDigest });
    assert.deepEqual(await submit(staged.invoiceId!, "legacy-overlap"), { outcome: "reconcile", reason: "legacy_period_active" });

    for (const action of [{ kind: "pause", when: "now" }, { kind: "downgrade", planId: "weekly" }] as const) {
      const owner = await person();
      const initial = await confirm(owner, "purchase", { kind: "buy", planId: "weekly" });
      assert.equal((await submit(initial.invoiceId!, `before-${action.kind}`)).outcome, "activated");
      const pending = await confirm(owner, "renew", { kind: "renew" });
      const change = await billing.preview(owner, "change", action);
      let racingPayment: ReturnType<typeof submit> | undefined;
      await db.transaction(async (tx) => {
        await createNeoServiceBilling(tx, options).confirm(owner, change);
        racingPayment = submit(pending.invoiceId!, `race-${action.kind}`);
      });
      assert.deepEqual(await racingPayment, { outcome: "reconcile", reason: "fenced" });
    }

    for (const kind of ["pause", "cancel"] as const) {
      const owner = await person();
      const initial = await confirm(owner, "purchase", { kind: "buy", planId: "weekly" });
      assert.equal((await submit(initial.invoiceId!, `G1-${kind}-start`)).outcome, "activated");
      const stale = await billing.preview(owner, "upgrade-before-stop", { kind: "upgrade", planId: "weekly" });
      const otherPreview = await billing.preview(owner, "other-same-state-preview", { kind: "cancel", when: "period_end" });
      await confirm(owner, "stop-at-end", { kind, when: "period_end" });
      await assert.rejects(billing.confirm(owner, otherPreview), { code: "review_required" });
      const denied = /Your current service is scheduled to stop/;
      await assert.rejects(billing.confirm(owner, stale), denied);
      await assert.rejects(billing.preview(owner, "upgrade-after-stop", { kind: "upgrade", planId: "weekly" }), denied);
      assert.equal(await db.queryOne(
        "SELECT 1 FROM neo_billing_service_periods WHERE predecessor_id = $1 AND purpose = 'upgrade'", [initial.periodId],
      ), undefined);
    }

    for (const action of [{ kind: "renew" }, { kind: "downgrade", planId: "weekly" }, { kind: "upgrade", planId: "weekly" }] as const) {
      const owner = await person();
      const initial = await confirm(owner, "purchase", { kind: "buy", planId: "weekly" });
      assert.equal((await submit(initial.invoiceId!, `G4-${action.kind}-start`)).outcome, "activated");
      const upgrade = await confirm(owner, "unpaid-upgrade", { kind: "upgrade", planId: "weekly" });
      const replacement = await confirm(owner, "replacement", action);
      assert.ok(replacement.invoiceId);
      assert.deepEqual(await submit(upgrade.invoiceId!, `G4-${action.kind}-old-charge`), { outcome: "reconcile", reason: "fenced" });
    }

    const lateOwner = await person();
    const lateOrder = await confirm(lateOwner, "late-order", { kind: "buy", planId: "weekly" });
    now = at(53);
    assert.deepEqual(await submit(lateOrder.invoiceId!, "checkout-end", { collectedAt: now.toISOString() }),
      { outcome: "reconcile", reason: "collection_outside_validity" });
    evidence.set("checkout-end", { ...evidence.get("checkout-end")!, collectedAt: new Date(now.getTime() - 1).toISOString() });
    assert.deepEqual(await worker.applyVerifiedServicePeriod("checkout-end"), { outcome: "reconcile", reason: "collection_outside_validity" });
    assert.equal((await billing.read(lateOwner)).paymentReviews[0]?.invoiceId, lateOrder.invoiceId);
    assert.equal((await billing.read(lateOwner)).paymentReviews[0]?.canWithdrawPayment, true);
    assert.equal((await billing.read(lateOwner)).pendingOrder, undefined);
    // The expired order doesn't prevent even the same plan from being quoted again.
    assert.equal((await billing.preview(lateOwner, "after-expiry", { kind: "buy", planId: "weekly" })).planId, "weekly");
    const withdrawal = await billing.preview(lateOwner, "withdraw-expired", { kind: "withdraw", invoiceId: lateOrder.invoiceId! });
    assert.equal(withdrawal.closingInvoiceId, lateOrder.invoiceId);
    assert.ok(withdrawal.effect.includes(lateOrder.invoiceId!));
    await billing.confirm(lateOwner, withdrawal);
    assert.equal((await billing.read(lateOwner)).canWithdrawPayment, false);
    assert.equal((await billing.read(lateOwner)).paymentReviews[0]?.canWithdrawPayment, false);
    const newOrder = await confirm(lateOwner, "new-order", { kind: "buy", planId: "weekly" });
    assert.equal((await submit(newOrder.invoiceId!, "new-charge-after-late")).outcome, "activated");
    const live = await billing.read(lateOwner);
    assert.equal(live.access, "active");
    assert.equal(live.paymentReviews[0]?.invoiceId, lateOrder.invoiceId);
    assert.equal(live.paymentReviews[0]?.message, "Payment received. This invoice is under review.");

    const withdrawnOwner = await person();
    const withdrawn = await confirm(withdrawnOwner, "first-order", { kind: "buy", planId: "weekly" });
    await assert.rejects(billing.preview(lateOwner, "withdraw-other-owner", { kind: "withdraw", invoiceId: withdrawn.invoiceId! }),
      { code: "unavailable" });
    assert.equal((await billing.read(withdrawnOwner)).pendingOrder?.invoiceId, withdrawn.invoiceId);
    for (const invoiceId of [undefined, null, [withdrawn.invoiceId]]) {
      await assert.rejects(billing.preview(withdrawnOwner, "withdraw-invalid-id",
        { kind: "withdraw", invoiceId: invoiceId as unknown as string }), { code: "unavailable" });
    }
    await confirm(withdrawnOwner, "withdraw-before-validity", { kind: "withdraw", invoiceId: withdrawn.invoiceId! });
    assert.deepEqual(await submit(withdrawn.invoiceId!, "reassigned-to-closed", { chargeId: "team-charge" }),
      { outcome: "reconcile", reason: "charge_already_allocated" });
    assert.equal(await db.queryOne(
      "SELECT 1 FROM neo_billing_received_payment_reviews WHERE invoice_id = $1 AND charge_id = 'team-charge'", [withdrawn.invoiceId],
    ), undefined);
    assert.deepEqual(await submit(withdrawn.invoiceId!, "paid-withdrawn-order"), { outcome: "reconcile", reason: "fenced" });
    assert.equal((await billing.read(withdrawnOwner)).pendingOrder, undefined);
    const liveOrder = await confirm(withdrawnOwner, "another-order", { kind: "buy", planId: "weekly" });
    await assert.rejects(billing.preview(withdrawnOwner, "withdraw-old-order", { kind: "withdraw", invoiceId: withdrawn.invoiceId! }),
      { code: "unavailable" });
    assert.equal((await billing.read(withdrawnOwner)).pendingOrder?.invoiceId, liveOrder.invoiceId);

    const supersededOwner = await person();
    const active = await confirm(supersededOwner, "purchase", { kind: "buy", planId: "weekly" });
    assert.equal((await submit(active.invoiceId!, "before-superseded-renewal")).outcome, "activated");
    const superseded = await confirm(supersededOwner, "first-renewal", { kind: "renew" });
    await confirm(supersededOwner, "replacement-renewal", { kind: "downgrade", planId: "weekly" });
    assert.deepEqual(await submit(superseded.invoiceId!, "paid-superseded-renewal"), { outcome: "reconcile", reason: "fenced" });
    assert.equal((await billing.read(supersededOwner)).paymentReviews[0]?.invoiceId, superseded.invoiceId);
    assert.ok((await confirm(supersededOwner, "later-renewal", { kind: "downgrade", planId: "weekly" })).invoiceId);

    const noBindingOwner = await person();
    const noBindingOrder = await confirm(noBindingOwner, "unconfigured", { kind: "buy", planId: "weekly" });
    const noBindingEvidence = (await db.queryOne<{ personal_owner_id: string }>(
      "SELECT personal_owner_id FROM neo_billing_invoices WHERE id = $1", [noBindingOrder.invoiceId],
    ))!;
    evidence.set("no-sandbox-binding", { ...binding, invoiceId: noBindingOrder.invoiceId!, workspaceId: null,
      personalOwnerId: noBindingEvidence.personal_owner_id, chargeId: "no-sandbox-binding", amountMinorUnits: 123, currency: "NGN", collectedAt: now.toISOString() });
    const withoutBinding = createNeoServiceBilling(db, { ...options, paymentBinding: undefined });
    assert.deepEqual(await withoutBinding.applyVerifiedServicePeriod("no-sandbox-binding"), { outcome: "reconcile", reason: "payment_binding_unconfigured" });
    assert.equal((await billing.read(noBindingOwner)).paymentReviews[0]?.status, "received_under_review");
    assert.deepEqual(await db.queryOne(
      "SELECT blocks_payment FROM neo_open_billing_payment_reviews WHERE invoice_id = $1", [noBindingOrder.invoiceId],
    ), { blocks_payment: false });
    await assert.rejects(billing.preview(noBindingOwner, "same-pending-order", { kind: "buy", planId: "weekly" }), { code: "conflict" });
    const differentOrder = await billing.preview(noBindingOwner, "different-order", { kind: "buy", planId: "long-grace" });
    assert.equal(differentOrder.closingInvoiceId, noBindingOrder.invoiceId);
    assert.ok((await billing.confirm(noBindingOwner, differentOrder)).invoiceId);

    const correctedBinding = { ...binding, recipient: "updated-recipient" };
    const correctedWorker = createNeoServiceBilling(peer, { ...options, paymentBinding: correctedBinding });
    for (const amountMinorUnits of [123, 124]) {
      const owner = await person();
      const invoice = await confirm(owner, "updated-recipient-order", { kind: "buy", planId: "weekly" });
      const ref = `updated-recipient-${amountMinorUnits}`;
      assert.deepEqual(await submit(invoice.invoiceId!, ref, { recipient: correctedBinding.recipient, amountMinorUnits }),
        { outcome: "reconcile", reason: "payment_binding_mismatch" });
      assert.equal((await billing.read(owner)).pendingOrder?.payment, "received_under_review");
      assert.deepEqual(await db.queryOne("SELECT blocks_payment FROM neo_open_billing_payment_reviews WHERE invoice_id = $1",
        [invoice.invoiceId]), { blocks_payment: false });
      if (amountMinorUnits === 123) {
        const correctedBilling = createNeoServiceBilling(db, { ...options, paymentBinding: correctedBinding });
        const race = await Promise.all([correctedWorker.applyVerifiedServicePeriod(ref), correctedBilling.applyVerifiedServicePeriod(ref)]);
        assert.deepEqual(race.map(({ outcome }) => outcome).sort(), ["activated", "replay"]);
        assert.equal((await billing.read(owner)).access, "active");
      } else {
        assert.deepEqual(await correctedWorker.applyVerifiedServicePeriod(ref), { outcome: "reconcile", reason: "amount_mismatch" });
        assert.deepEqual(await db.queryOne("SELECT blocks_payment FROM neo_open_billing_payment_reviews WHERE invoice_id = $1",
          [invoice.invoiceId]), { blocks_payment: true });
      }
      assert.ok((await billing.read(owner)).paymentReviews.some(({ status }) => status === "received_review_closed"));
    }

    const financeClose = async (tx: typeof db, invoiceId: string) => tx.execute(
      `INSERT INTO neo_billing_subscription_events (personal_owner_id, operation_key, kind, command_digest, plan_version_id, state, recorded_at)
       SELECT e.personal_owner_id, 'finance-' || e.operation_key, 'payment_review_resolved', e.command_digest, e.plan_version_id,
         jsonb_build_object('reviewOperationId', e.operation_key, 'reason', 'synthetic_refund'), $2
       FROM neo_billing_subscription_events e JOIN neo_open_billing_payment_reviews r
         ON (r.personal_owner_id, r.operation_key) = (e.personal_owner_id, e.operation_key)
       WHERE e.kind = 'payment_review' AND r.invoice_id = $1`, [invoiceId, now],
    );
    for (const misconfigured of ["missing-setting", "wrong-recipient"] as const) {
      for (const withdrawn of [false, true]) {
        const owner = await person();
        const order = await confirm(owner, "before-finance-close", { kind: "buy", planId: "weekly" });
        const ref = `finance-close-${misconfigured}-${withdrawn}`;
        const missing = misconfigured === "missing-setting";
        const reason = missing ? "payment_binding_unconfigured" : "payment_binding_mismatch";
        assert.deepEqual(await submit(order.invoiceId!, ref, { recipient: correctedBinding.recipient },
          missing ? withoutBinding : worker), { outcome: "reconcile", reason });
        if (withdrawn) await confirm(owner, "withdraw-before-finance-close", { kind: "withdraw", invoiceId: order.invoiceId! });
        const before = await billing.read(owner);
        assert.equal((await financeClose(db, order.invoiceId!)).changes, 1);
        for (const amountMinorUnits of [123, 124]) {
          evidence.set(ref, { ...evidence.get(ref)!, amountMinorUnits });
          assert.deepEqual(await correctedWorker.applyVerifiedServicePeriod(ref), { outcome: "reconcile", reason });
        }
        const after = await billing.read(owner);
        assert.equal(after.access, "none");
        assert.equal(after.pendingOrder?.invoiceId, before.pendingOrder?.invoiceId);
        assert.deepEqual(after.paymentReviews.map(({ chargeId, status }) => ({ chargeId, status })),
          [{ chargeId: ref, status: "received_review_closed" }]);
        const replacement = await confirm(owner, "replace-after-finance-close", { kind: "buy", planId: "weekly" });
        assert.notEqual(replacement.invoiceId, order.invoiceId);
        assert.equal((await submit(replacement.invoiceId!, `fresh-${ref}`)).outcome, "activated");
      }
    }

    const racingOwner = await person();
    const racingOrder = await confirm(racingOwner, "finance-race-order", { kind: "buy", planId: "weekly" });
    const raceRef = "finance-close-versus-redelivery";
    assert.deepEqual(await submit(racingOrder.invoiceId!, raceRef, { recipient: correctedBinding.recipient }),
      { outcome: "reconcile", reason: "payment_binding_mismatch" });
    let racingDelivery!: ReturnType<typeof correctedWorker.applyVerifiedServicePeriod>;
    await db.transaction(async (tx) => {
      assert.equal((await financeClose(tx, racingOrder.invoiceId!)).changes, 1);
      let start!: (pid: number) => void;
      const paymentPid = new Promise<number>((resolve) => { start = resolve; });
      racingDelivery = peer!.transaction(async (paymentTx) => {
        const { pid } = (await paymentTx.queryOne<{ pid: number }>("SELECT pg_backend_pid() AS pid"))!;
        start(pid);
        return createNeoServiceBilling(paymentTx, { ...options, paymentBinding: correctedBinding }).applyVerifiedServicePeriod(raceRef);
      });
      const pid = await paymentPid;
      const deadline = Date.now() + 6_000;
      let waiting = false;
      while (!waiting && Date.now() < deadline) {
        waiting = Boolean(await tx.queryOne("SELECT 1 FROM pg_locks WHERE pid = $1 AND NOT granted AND locktype = 'transactionid'", [pid]));
        if (!waiting) await new Promise((resolve) => setTimeout(resolve, 25));
      }
      assert.ok(waiting, "Redelivery must contend with the uncommitted finance close");
    });
    assert.deepEqual(await racingDelivery, { outcome: "reconcile", reason: "payment_binding_mismatch" });
    assert.equal((await billing.read(racingOwner)).access, "none");
    assert.deepEqual((await billing.read(racingOwner)).paymentReviews.map(({ status }) => status), ["received_review_closed"]);

    const noChargeOwner = await person();
    const noChargeOrder = await confirm(noChargeOwner, "empty-charge-order", { kind: "buy", planId: "weekly" });
    assert.deepEqual(await submit(noChargeOrder.invoiceId!, "empty-charge", { chargeId: "" }),
      { outcome: "reconcile", reason: "payment_binding_mismatch" });
    assert.equal((await billing.read(noChargeOwner)).access, "none");

    const firstClaimant = await person();
    const secondClaimant = await person();
    const firstClaim = await confirm(firstClaimant, "first-claim", { kind: "buy", planId: "weekly" });
    const secondClaim = await confirm(secondClaimant, "second-claim", { kind: "buy", planId: "weekly" });
    const disputedCharge = "charge-with-competing-invoices";
    const sharedEvidence = { ...binding, workspaceId: null, chargeId: disputedCharge, currency: "NGN", collectedAt: now.toISOString() };
    for (const [ref, invoiceId, amountMinorUnits] of [
      ["first-claim", firstClaim.invoiceId!, 124], ["second-claim", secondClaim.invoiceId!, 123],
    ] as const) {
      const owner = await db.queryOne<{ personal_owner_id: string }>(
        "SELECT personal_owner_id FROM neo_billing_invoices WHERE id = $1", [invoiceId],
      );
      evidence.set(ref, { ...sharedEvidence, invoiceId, personalOwnerId: owner!.personal_owner_id, amountMinorUnits });
    }
    let competingResult!: ReturnType<typeof worker.applyVerifiedServicePeriod>;
    await db.transaction(async (tx) => {
      assert.deepEqual(await createNeoServiceBilling(tx, options).applyVerifiedServicePeriod("first-claim"),
        { outcome: "reconcile", reason: "amount_mismatch" });
      competingResult = worker.applyVerifiedServicePeriod("second-claim");
    });
    assert.deepEqual(await competingResult, { outcome: "reconcile", reason: "charge_under_review" });
    assert.deepEqual((await billing.read(secondClaimant)).paymentReviews, []);
    assert.deepEqual(await db.queryOne(
      `SELECT state->>'invoiceId' AS "invoiceId", state->>'conflictingInvoiceId' AS "conflictingInvoiceId"
       FROM neo_billing_subscription_events WHERE kind = 'payment_review' AND state->>'reason' = 'charge_under_review'
         AND state->>'chargeId' = $1`, [disputedCharge],
    ), { invoiceId: secondClaim.invoiceId, conflictingInvoiceId: firstClaim.invoiceId });
    const otherProvider = { ...binding, provider: "another-synthetic-provider" };
    const otherProviderWorker = createNeoServiceBilling(peer, { ...options, paymentBinding: otherProvider });
    const otherProviderOwner = await person();
    const otherProviderOrder = await confirm(otherProviderOwner, "other-provider-claim", { kind: "buy", planId: "weekly" });
    assert.equal((await submit(otherProviderOrder.invoiceId!, "other-provider-claim",
      { provider: otherProvider.provider, chargeId: disputedCharge }, otherProviderWorker)).outcome, "activated");
    await db.execute(
      `INSERT INTO neo_billing_subscription_events (personal_owner_id, operation_key, kind, command_digest, plan_version_id, state, recorded_at)
       SELECT e.personal_owner_id, 'resolve-first-claim', 'payment_review_resolved', e.command_digest, e.plan_version_id,
         jsonb_build_object('reviewOperationId', e.operation_key), $2
       FROM neo_billing_subscription_events e JOIN neo_open_billing_payment_reviews r
         ON (r.personal_owner_id, r.operation_key) = (e.personal_owner_id, e.operation_key)
       WHERE e.kind = 'payment_review' AND r.invoice_id = $1`, [firstClaim.invoiceId, now],
    );
    assert.equal((await worker.applyVerifiedServicePeriod("second-claim")).outcome, "activated");
    assert.equal((await billing.read(firstClaimant)).access, "none");

    const longGraceOwner = await person();
    const shortTerm = await confirm(longGraceOwner, "short-term", { kind: "buy", planId: "long-grace" });
    assert.equal((await submit(shortTerm.invoiceId!, "short-term-paid")).outcome, "activated");
    now = at(56);
    const graceOffer = await billing.preview(longGraceOwner, "new-term-in-grace", { kind: "renew" });
    assert.equal(graceOffer.effectiveAt, null);
    const graceOrder = await billing.confirm(longGraceOwner, graceOffer);
    assert.deepEqual(await db.queryOne("SELECT start_rule, period_starts_at, period_ends_at FROM neo_billing_invoices WHERE id = $1", [graceOrder.invoiceId]),
      { start_rule: "activation", period_starts_at: null, period_ends_at: null });

    const skewOwner = await person();
    const paid = await confirm(skewOwner, "paid", { kind: "buy", planId: "weekly" });
    assert.equal((await submit(paid.invoiceId!, "paid-before-skew")).outcome, "activated");
    const skewRenewal = await confirm(skewOwner, "skew-renewal", { kind: "renew" });
    const skewOwnerId = (await db.queryOne<{ personal_owner_id: string }>(
      "SELECT personal_owner_id FROM neo_billing_invoices WHERE id = $1", [skewRenewal.invoiceId],
    ))!.personal_owner_id;
    const nextBoundary = at(63);
    now = new Date(nextBoundary.getTime() - 2_000);
    evidence.set("skew-at-boundary", { ...binding, invoiceId: skewRenewal.invoiceId!, workspaceId: null,
      personalOwnerId: skewOwnerId, chargeId: "skew-at-boundary", amountMinorUnits: 123, currency: "NGN",
      collectedAt: new Date(nextBoundary.getTime() + 2_000).toISOString() });
    await db.transaction(async (tx) => {
      assert.deepEqual(await createNeoServiceBilling(tx, options).applyVerifiedServicePeriod("skew-at-boundary"), {
        outcome: "activated", periodId: skewRenewal.periodId, startsAt: nextBoundary.toISOString(), endsAt: at(70).toISOString(),
      });
      const providerScope = JSON.stringify([binding.environment, binding.provider, binding.account]);
      assert.equal(await peer!.transaction(async (probe) => (await probe.queryOne<{ acquired: boolean }>(
        "SELECT pg_try_advisory_xact_lock(hashtextextended($1, 0)) AS acquired",
        [JSON.stringify(["neo-billing-charge", providerScope, "skew-at-boundary"])],
      ))!.acquired), false);
    });
    await erasePersonalServiceBilling(db, skewOwner.userId, now.toISOString());
    assert.ok(await db.queryOne("SELECT 1 FROM neo_billing_subscription_events WHERE kind = 'paid_period_stopped' AND state->>'periodId' = $1",
      [skewRenewal.periodId]));

    // Each way of closing an order removes every payment instruction from its next rendered invoice.
    for (const kind of ["withdraw", "replace", "cancel", "pause"] as const) {
      now = baseline;
      const invoiceWorkspace = await createNeoWorkspace(db, { actorUserId: teamUser.id, name: `Synthetic ${kind}`, environment: "test" });
      const actor = { ...team, workspaceId: invoiceWorkspace.id };
      const initial = await confirm(actor, "purchase", { kind: "buy", planId: "weekly" });
      assert.equal((await submit(initial.invoiceId!, `H2-${kind}-paid`)).outcome, "activated");
      const pending = await confirm(actor, "renew", { kind: "renew" });
      const source = { kind: "invoice", invoiceId: pending.invoiceId! } as const;
      const openCopy = await generateNeoDocument(db, actor, { source, operationKey: "open-invoice" });
      const openHtml = (await db.queryOne<{ html: string }>("SELECT html FROM neo_generated_document_versions WHERE id = $1",
        [openCopy.versionId]))!.html;
      assert.match(openHtml, /Period starts/);
      assert.match(openHtml, /Renewal after expiry/);
      assert.match(openHtml, /Payment valid before/);
      const action = kind === "withdraw" ? { kind, invoiceId: pending.invoiceId! } as const
        : kind === "replace" ? { kind: "downgrade", planId: "weekly" } as const
          : { kind, when: "period_end" } as const;
      const preview = await billing.preview(actor, "close-pending-order", action);
      assert.equal(preview.closingInvoiceId, pending.invoiceId);
      assert.ok(preview.effect.includes(pending.invoiceId!));
      await billing.confirm(actor, preview);
      const closed = await generateNeoDocument(db, actor, { source, operationKey: "closed-invoice", regenerateFrom: 1 });
      const closedHtml = (await db.queryOne<{ html: string }>("SELECT html FROM neo_generated_document_versions WHERE id = $1", [closed.versionId]))!.html;
      assert.match(closedHtml, /Closed\. Do not pay this invoice\./);
      assert.doesNotMatch(closedHtml, /Period starts|Period ends|Starts when payment is confirmed|Renewal after expiry|Payment valid before/);
    }

    const endedWorkspace = await createNeoWorkspace(db, { actorUserId: teamUser.id, name: "Synthetic ended", environment: "test" });
    const endedActor = { ...team, workspaceId: endedWorkspace.id };
    now = at(-2);
    const ended = await confirm(endedActor, "ended-order", { kind: "buy", planId: "long-grace" });
    assert.equal((await submit(ended.invoiceId!, "H2-paid-ended")).outcome, "activated");
    now = baseline;
    const nextPaidOrder = await confirm(endedActor, "next-order", { kind: "buy", planId: "weekly" });
    assert.equal((await submit(nextPaidOrder.invoiceId!, "H2-paid-current")).outcome, "activated");
    const paidHistory = await generateNeoDocument(db, endedActor, {
      source: { kind: "invoice", invoiceId: ended.invoiceId! }, operationKey: "ended-paid-invoice",
    });
    const paidHistoryHtml = await db.queryOne<{ html: string }>("SELECT html FROM neo_generated_document_versions WHERE id = $1", [paidHistory.versionId]);
    assert.match(paidHistoryHtml!.html, /<dt>Payment status at generation<\/dt><dd>Paid<\/dd>/);
    assert.doesNotMatch(paidHistoryHtml!.html, /Do not pay this invoice/);

    const expiryWorkspace = await createNeoWorkspace(db, { actorUserId: teamUser.id, name: "Synthetic expiry", environment: "test" });
    const expiryActor = { ...team, workspaceId: expiryWorkspace.id };
    now = at(-1);
    const firstPaid = await confirm(expiryActor, "paid-before-expiry", { kind: "buy", planId: "short-checkout" });
    assert.equal((await submit(firstPaid.invoiceId!, "expiry-workspace-paid")).outcome, "activated");
    const paidAfterDeadline = await generateNeoDocument(db, expiryActor, {
      source: { kind: "invoice", invoiceId: firstPaid.invoiceId! }, operationKey: "paid-after-deadline-copy",
    });
    const paidAfterDeadlineHtml = (await db.queryOne<{ html: string }>("SELECT html FROM neo_generated_document_versions WHERE id = $1",
      [paidAfterDeadline.versionId]))!.html;
    assert.match(paidAfterDeadlineHtml, /<dt>Payment status at generation<\/dt><dd>Paid<\/dd>/);
    assert.doesNotMatch(paidAfterDeadlineHtml, /Expired\. Do not pay this invoice\.|Payment valid before|Starts when payment is confirmed/);
    const expiredOrder = await confirm(expiryActor, "expire-unpaid", { kind: "renew" });
    const expiredCopy = await generateNeoDocument(db, expiryActor, {
      source: { kind: "invoice", invoiceId: expiredOrder.invoiceId! }, operationKey: "expired-invoice",
    });
    const expiryHtml = (await db.queryOne<{ html: string }>("SELECT html FROM neo_generated_document_versions WHERE id = $1",
      [expiredCopy.versionId]))!.html;
    assert.match(expiryHtml, /<dt>Payment status at generation<\/dt><dd>Expired<\/dd>/);
    assert.match(expiryHtml, /Expired\. Do not pay this invoice\./);
    assert.doesNotMatch(expiryHtml, /Payment valid before|Period starts|Renewal after expiry/);
    now = baseline;
    assert.deepEqual(await submit(expiredOrder.invoiceId!, "paid-expired-unpaid-order"),
      { outcome: "reconcile", reason: "collection_outside_validity" });
    const reviewedAfterDeadline = await generateNeoDocument(db, expiryActor, {
      source: { kind: "invoice", invoiceId: expiredOrder.invoiceId! }, operationKey: "reviewed-after-deadline-copy", regenerateFrom: 1,
    });
    const reviewedAfterDeadlineHtml = (await db.queryOne<{ html: string }>("SELECT html FROM neo_generated_document_versions WHERE id = $1",
      [reviewedAfterDeadline.versionId]))!.html;
    assert.match(reviewedAfterDeadlineHtml, /Payment received\. This invoice is under review\./);
    assert.doesNotMatch(reviewedAfterDeadlineHtml, /Expired\. Do not pay this invoice\.|<dd>Expired<\/dd>|An extra payment is under review\./);

    const renewalWorkspace = await createNeoWorkspace(db, { actorUserId: teamUser.id, name: "Synthetic late renewal", environment: "test" });
    const renewalActor = { ...team, workspaceId: renewalWorkspace.id };
    now = at(-9);
    const firstTerm = await confirm(renewalActor, "first-term", { kind: "buy", planId: "weekly" });
    assert.equal((await submit(firstTerm.invoiceId!, "late-renewal-first-paid")).outcome, "activated");
    const renewalOrder = await confirm(renewalActor, "late-renewal", { kind: "renew" });
    now = at(-1);
    assert.deepEqual(await submit(renewalOrder.invoiceId!, "late-renewal-paid"), {
      outcome: "activated", periodId: renewalOrder.periodId, startsAt: at(-1).toISOString(), endsAt: at(6).toISOString(),
    });
    const renewedCopy = await generateNeoDocument(db, renewalActor, {
      source: { kind: "invoice", invoiceId: renewalOrder.invoiceId! }, operationKey: "late-renewal-invoice",
    });
    const renewedHtml = (await db.queryOne<{ html: string }>("SELECT html FROM neo_generated_document_versions WHERE id = $1",
      [renewedCopy.versionId]))!.html;
    assert.ok(renewedHtml.includes(`<dt>Period starts</dt><dd>${at(-1).toISOString()}</dd>`));
    assert.ok(renewedHtml.includes(`<dt>Period ends</dt><dd>${at(6).toISOString()}</dd>`));
    assert.match(renewedHtml, /<dt>Payment status at generation<\/dt><dd>Paid<\/dd>/);
    assert.doesNotMatch(renewedHtml, /Payment valid before|Starts when payment is confirmed|Renewal after expiry/);
  } finally {
    await peer?.close();
    await db.close();
  }
});
