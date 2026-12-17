import assert from "node:assert/strict";
import { createHmac, randomUUID } from "node:crypto";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";

import { createUser } from "../src/commerce/commerce";
import { createNeoWorkspaceBilling } from "../src/neo-core/workspace-billing";
import { recordNeoWorkspaceAuditEvent } from "../src/neo-core/workspace-audit";
import { createNeoWorkspace } from "../src/neo-core/workspaces";
import { openDatabase, runMigrations, testPostgresDatabaseUrl } from "../src/shared/db";

test("sandbox subscription changes and metering share the workspace boundary and preserve accepted usage", async () => {
  const schema = `test_billing_${randomUUID().replaceAll("-", "")}`;
  const databaseUrl = testPostgresDatabaseUrl();
  const db = openDatabase(databaseUrl, { schema });
  let secondConnection: ReturnType<typeof openDatabase> | undefined;
  try {
    await runMigrations(db);
    const peer = secondConnection = openDatabase(databaseUrl, { schema, dropSchemaOnClose: false });
    const owner = await createUser(db, { phoneNumber: "+2348016600001", name: "Billing Owner", roles: ["merchant_owner"] });
    const other = await createUser(db, { phoneNumber: "+2348016600002", name: "Other Owner", roles: ["merchant_owner"] });
    const workspace = await createNeoWorkspace(db, { actorUserId: owner.id, name: "Billing Workspace", environment: "test" });
    const otherWorkspace = await createNeoWorkspace(db, { actorUserId: other.id, name: "Another Workspace", environment: "test" });
    const ownerContext = { workspaceId: workspace.id, actorUserId: owner.id };
    const period = { startsAt: "2030-01-01T00:00:00.000Z", endsAt: "2030-02-01T00:00:00.000Z" };
    const nextPeriod = { startsAt: period.endsAt, endsAt: "2030-03-01T00:00:00.000Z" };
    let current = new Date(period.startsAt);
    const clock = () => current;
    const sign = (raw: string) => createHmac("sha256", "synthetic-billing-fixture").update(raw).digest("hex");
    const billing = createNeoWorkspaceBilling(db, {
      clock,
      sandbox: {
        provider: "fixture",
        async verifyReceipt(payload) {
          if (!payload || typeof payload !== "object" || !("raw" in payload) || typeof payload.raw !== "string"
            || !("signature" in payload) || payload.signature !== sign(payload.raw)) return undefined;
          return JSON.parse(payload.raw);
        },
      },
    });
    const concurrent = createNeoWorkspaceBilling(peer, { clock });
    await db.execute(
      `INSERT INTO neo_billing_plan_versions (id, plan_key, version, display_name, limits, amount_minor_units, currency) VALUES
       ('demo-v1','demo',1,'Demo plan','{"messages":2,"storage_bytes":5,"team_seats":1}',NULL,NULL),
       ('demo-v2','demo',2,'Expanded plan','{"messages":4,"storage_bytes":10,"team_seats":2}',120000,'NGN')`,
    );
    assert.deepEqual(await billing.check(workspace.id, "messages"), { allowed: false, reason: "inactive_subscription", used: 0, limit: 0 });
    const trial = { kind: "start_trial", planVersionId: "demo-v1", period, trialEndsAt: "2030-01-03T00:00:00.000Z" } as const;
    const trialRequest = { ...ownerContext, operationId: "begin-trial", transition: trial };
    await assert.rejects(billing.change({ ...trialRequest, actorUserId: other.id }), { code: "forbidden" });
    assert.equal((await billing.change(trialRequest)).subscription.status, "trial");
    assert.equal((await billing.change(trialRequest)).replay, true);
    await assert.rejects(billing.change({ ...trialRequest, transition: { ...trial, planVersionId: "demo-v2" } }), { code: "conflict" });
    await assert.rejects(billing.readStatement(workspace.id, other.id), { code: "forbidden" });
    assert.equal(await billing.readStatement(otherWorkspace.id, other.id), undefined);
    assert.deepEqual(await billing.check(workspace.id, "automation_runs"), { allowed: false, reason: "metric_unavailable", used: 0, limit: 0 });
    const use = (operationId: string, delta = 1) =>
      ({ workspaceId: workspace.id, source: "fixture", operationId, metric: "messages" as const, delta });
    const first = use("message-one");
    assert.deepEqual(await billing.meter(first), { allowed: true, used: 1, limit: 2, replay: false });
    const finalUnit = await Promise.all([billing.meter(use("message-two")), concurrent.meter(use("message-three"))]);
    assert.equal(finalUnit.filter(({ allowed }) => allowed).length, 1);
    assert.deepEqual(await concurrent.meter(first), { allowed: true, used: 1, limit: 2, replay: true });
    await assert.rejects(billing.meter({ ...first, delta: 2 }), { code: "conflict" });
    assert.equal((await billing.check(otherWorkspace.id, "messages")).used, 0);
    assert.deepEqual(await billing.meter({ ...use("store", 5), metric: "storage_bytes" }), { allowed: true, used: 5, limit: 5, replay: false });
    await db.execute("UPDATE neo_billing_plan_versions SET enabled = FALSE WHERE id = 'demo-v1'");
    await assert.rejects(db.execute("UPDATE neo_billing_plan_versions SET limits = '{}' WHERE id = 'demo-v1'"), { code: "23514" });
    const samePlanActivation = { ...ownerContext, operationId: "convert-on-disabled-terms", transition: { kind: "activate", planVersionId: "demo-v1", period } } as const;
    await assert.rejects(billing.change(samePlanActivation), { code: "invalid_input" });
    assert.equal((await billing.readStatement(workspace.id, owner.id))?.active, true);
    current = new Date(trial.trialEndsAt);
    assert.equal((await billing.check(workspace.id, "messages")).allowed, false);
    await assert.rejects(billing.change(samePlanActivation), { code: "invalid_input" });
    assert.equal((await billing.readStatement(workspace.id, owner.id))?.status, "trial");
    await billing.change({ ...ownerContext, operationId: "convert", transition: { kind: "activate", planVersionId: "demo-v2", period } });
    assert.deepEqual(await billing.check(workspace.id, "messages"), { allowed: true, used: 2, limit: 4 });
    await assert.rejects(db.transaction(async () => {
      assert.equal((await billing.meter(use("nested-replay"))).allowed, true);
      throw new Error("roll back the caller");
    }), /roll back the caller/);
    assert.equal((await billing.check(workspace.id, "messages")).used, 2);
    const nested = await db.transaction(async () => await Promise.all([
      billing.meter(use("nested-replay")), billing.meter(use("nested-replay")),
      billing.meter(use("nested-last-unit")), billing.meter(use("nested-too-many")),
    ]));
    assert.deepEqual(nested.map((decision) => decision.allowed && Boolean(decision.replay)), [false, true, false, false]);
    assert.equal(nested.filter(({ allowed }) => allowed).length, 3);
    const invoice = await billing.issueSandboxInvoice(ownerContext);
    assert.deepEqual(await billing.issueSandboxInvoice(ownerContext), invoice);
    const receipt = (eventId: string, amountMinorUnits: number) => {
      const raw = JSON.stringify({ eventId, amountMinorUnits, currency: "NGN", invoiceId: invoice.id, environment: "sandbox" });
      return { raw, signature: sign(raw) };
    };
    const payment = { ...ownerContext, invoiceId: invoice.id };
    await assert.rejects(billing.reconcileSandboxReceipt({ ...payment, payload: { ...receipt("bad", 120000), signature: "bad" } }),
      { code: "invalid_input" });
    await assert.rejects(billing.reconcileSandboxReceipt({
      workspaceId: otherWorkspace.id, actorUserId: other.id, invoiceId: invoice.id, payload: receipt("foreign", 120000),
    }), { code: "forbidden" });
    assert.deepEqual(await billing.reconcileSandboxReceipt({ ...payment, payload: receipt("wrong-amount", 1) }),
      { disposition: "mismatch", replay: false });
    assert.deepEqual(await billing.reconcileSandboxReceipt({ ...payment, payload: receipt("invoice-paid", 120000) }),
      { disposition: "matched", replay: false });
    assert.deepEqual(await billing.reconcileSandboxReceipt({ ...payment, payload: receipt("invoice-paid", 120000) }),
      { disposition: "matched", replay: true });
    assert.deepEqual(await billing.reconcileSandboxReceipt({ ...payment, payload: receipt("another-payment", 120000) }),
      { disposition: "duplicate_payment", replay: false });
    assert.equal((await billing.readStatement(workspace.id, owner.id))?.invoice?.paid, true);
    const grace = "2030-01-06T00:00:00.000Z";
    await billing.change({ ...ownerContext, operationId: "mark-overdue", transition: { kind: "overdue", graceEndsAt: grace } });
    assert.equal((await billing.check(workspace.id, "storage_bytes")).allowed, true);
    current = new Date(grace);
    assert.deepEqual(await billing.check(workspace.id, "storage_bytes"),
      { allowed: false, reason: "inactive_subscription", used: 5, limit: 10 });
    current = new Date(period.endsAt);
    for (const startsAt of [period.startsAt, "2030-01-15T00:00:00.000Z"]) {
      await assert.rejects(billing.change({
        ...ownerContext, operationId: "overlap", transition: { kind: "activate", planVersionId: "demo-v2", period: { ...nextPeriod, startsAt } },
      }), { code: "conflict" });
    }
    await billing.change({ ...ownerContext, operationId: "renew-period", transition: { kind: "renew", period: nextPeriod } });
    assert.deepEqual(await billing.check(workspace.id, "messages"), { allowed: true, used: 0, limit: 4 });
    assert.deepEqual(await billing.meter(first), { allowed: true, used: 1, limit: 2, replay: true });
    assert.deepEqual(await billing.check(workspace.id, "storage_bytes"), { allowed: true, used: 5, limit: 10 });
    const previous = await billing.readStatement(workspace.id, owner.id, period.startsAt);
    assert.equal(previous?.endsAt, period.endsAt);
    assert.equal(previous?.invoice?.id, invoice.id);
    assert.deepEqual(previous?.invoice?.receipts.find(({ disposition }) => disposition === "matched"), {
      provider: "fixture", eventId: "invoice-paid", disposition: "matched",
    });
    assert.deepEqual(previous?.usage.find(({ metric }) => metric === "messages"), { metric: "messages", units: "4", evidenceCount: 4 });
    assert.equal((await billing.readStatement(workspace.id, owner.id))?.invoice, undefined);

    const { pendingAuditMeter } = await peer.transaction(async (tx) => {
      await tx.execute("SELECT pg_advisory_xact_lock(hashtext($1))", [`neo-workspace-audit:${workspace.id}`]);
      const pendingAuditMeter = billing.meter(use("audit-race"));
      void pendingAuditMeter.catch(() => undefined);
      let billingWaits = false;
      for (let attempt = 0; attempt < 100 && !billingWaits; attempt += 1) {
        const lock = await tx.queryOne<{ waiting: boolean }>(
          `SELECT EXISTS (SELECT 1 FROM pg_locks WHERE locktype = 'advisory' AND NOT granted
             AND pg_backend_pid() = ANY(pg_blocking_pids(pid))) AS waiting`,
        );
        billingWaits = Boolean(lock?.waiting);
        if (!billingWaits) await delay(15);
      }
      assert(billingWaits, "Billing must reach audit while the ordinary audit writer holds its lock.");
      await recordNeoWorkspaceAuditEvent(tx, {
        workspaceId: workspace.id, actor: { type: "system" }, action: "neo.billing_fixture.concurrent_audit",
        subjectType: "fixture", subjectId: "audit-race",
      });
      return { pendingAuditMeter };
    });
    assert.equal((await pendingAuditMeter).allowed, true);
    await db.execute("UPDATE neo_billing_plan_versions SET enabled = FALSE WHERE id = 'demo-v2'");
    await billing.change({ ...ownerContext, operationId: "cancel-plan", transition: { kind: "cancel" } });
    assert.equal((await billing.readStatement(workspace.id, owner.id))?.active, true);
    assert.equal((await billing.check(workspace.id, "messages")).allowed, true);
    current = new Date(nextPeriod.endsAt);
    assert.equal((await billing.readStatement(workspace.id, owner.id))?.status, "cancelled");
    assert.deepEqual(await billing.meter({ ...use("release", -5), metric: "storage_bytes" }),
      { allowed: true, used: 0, limit: 10, replay: false });
    const activation = { ...ownerContext, operationId: "reactivate",
      transition: { kind: "activate", planVersionId: "demo-v2",
        period: { startsAt: nextPeriod.endsAt, endsAt: "2030-04-01T00:00:00.000Z" } },
    } as const;
    await assert.rejects(billing.change(activation), { code: "invalid_input" });
    await billing.change({ ...ownerContext, operationId: "confirm-cancelled", transition: { kind: "cancel" } });
    await assert.rejects(billing.change(activation), { code: "invalid_input" });
    assert.equal((await billing.readStatement(workspace.id, owner.id))?.status, "cancelled");
    await db.execute("UPDATE neo_billing_plan_versions SET enabled = TRUE WHERE id = 'demo-v2'");
    const reactivated = await billing.change(activation);
    assert.equal(reactivated.subscription.active, true);
    await assert.rejects(db.execute("DELETE FROM neo_billing_usage_events WHERE workspace_id = $1", [workspace.id]), { code: "23514" });
    for (const table of ["neo_billing_usage_events", "neo_billing_invoice_receipts"]) {
      await assert.rejects(db.execute(`TRUNCATE ${table}`), { code: "23514" });
    }
  } finally {
    await secondConnection?.close();
    await db.close();
  }
});
