import assert from "node:assert/strict";
import { createHash, createHmac, randomUUID } from "node:crypto";
import { copyFileSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";

import { createUser } from "../src/commerce/commerce";
import { acceptNeoWorkspaceInvitation, createNeoWorkspaceInvitation } from "../src/neo-core/membership";
import { createNeoWorkspaceBilling } from "../src/neo-core/workspace-billing";
import { confirmTestBillingChange } from "./helpers/neo-billing";
import { recordNeoWorkspaceAuditEvent } from "../src/neo-core/workspace-audit";
import { createNeoWorkspace } from "../src/neo-core/workspaces";
import { openDatabase, openTestDatabase, runMigrations, testPostgresDatabaseUrl } from "../src/shared/db";

test("migration 170 adopts active seats and generated HTML in an existing sandbox subscription once", async () => {
  const db = openTestDatabase();
  const priorMigrations = mkdtempSync(join(tmpdir(), "neo-billing-170-"));
  try {
    const migrations = resolve(import.meta.dirname, "../db/migrations");
    for (const name of readdirSync(migrations).filter((file) => file.endsWith(".sql") && file < "170_")) {
      copyFileSync(join(migrations, name), join(priorMigrations, name));
    }
    await runMigrations(db, priorMigrations);
    const owner = await createUser(db, { phoneNumber: "+2348016600190", name: "Existing owner", roles: ["merchant_owner"] });
    const workspace = await createNeoWorkspace(db, { actorUserId: owner.id, name: "Existing workspace", environment: "test" });
    await db.execute(`INSERT INTO neo_billing_plan_versions (id, plan_key, version, display_name, limits)
      VALUES ('legacy-v1', 'legacy', 1, 'Existing plan', '{"team_seats":1,"storage_bytes":100}')`);
    await db.execute(`INSERT INTO neo_workspace_subscriptions
      (workspace_id, plan_version_id, status, period_starts_at, period_ends_at, updated_at)
      VALUES ($1, 'legacy-v1', 'active', CURRENT_TIMESTAMP - INTERVAL '1 day',
        CURRENT_TIMESTAMP + INTERVAL '1 day', CURRENT_TIMESTAMP)`, [workspace.id]);
    const html = "<p>Résumé</p>";
    await db.execute(`INSERT INTO neo_billing_invoices
      (id, workspace_id, plan_version_id, period_starts_at, period_ends_at, amount_minor_units, currency, created_at)
      SELECT 'old-invoice', workspace_id, plan_version_id, period_starts_at, period_ends_at, 100, 'NGN', CURRENT_TIMESTAMP
      FROM neo_workspace_subscriptions WHERE workspace_id = $1`, [workspace.id]);
    await db.execute(`INSERT INTO neo_generated_documents (id, workspace_id, kind, source_id, serial, invoice_id)
      VALUES ('old-document', $1, 'invoice', 'old-invoice', 'INVOICE-001', 'old-invoice')`, [workspace.id]);
    await db.execute(`INSERT INTO neo_generated_document_versions
      (id, workspace_id, document_id, revision, template_version, operation_key, html, sha256, generated_by_user_id, generated_at)
      VALUES ('old-version', $1, 'old-document', 1, 1, 'original', $2, $3, $4, CURRENT_TIMESTAMP)`,
    [workspace.id, html, createHash("sha256").update(html).digest("hex"), owner.id]);
    await runMigrations(db);
    await runMigrations(db);
    assert.deepEqual(await createNeoWorkspaceBilling(db).check(workspace.id, "team_seats"),
      { allowed: false, reason: "limit_reached", used: 1, limit: 1 });
    assert.deepEqual(await createNeoWorkspaceBilling(db).check(workspace.id, "storage_bytes"),
      { allowed: true, used: Buffer.byteLength(html), limit: 100 });
  } finally {
    rmSync(priorMigrations, { recursive: true, force: true });
    await db.close();
  }
});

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
       ('demo-v2','demo',2,'Expanded plan','{"messages":4,"storage_bytes":10,"team_seats":7}',120000,'NGN')`,
    );
    assert.deepEqual(await billing.check(workspace.id, "messages"), { allowed: false, reason: "inactive_subscription", used: 0, limit: 0 });
    const trial = { kind: "start_trial", planVersionId: "demo-v1", period, trialEndsAt: "2030-01-03T00:00:00.000Z" } as const;
    const trialRequest = { ...ownerContext, operationId: "begin-trial", transition: trial };
    await assert.rejects(confirmTestBillingChange(billing, { ...trialRequest, actorUserId: other.id }), { code: "forbidden" });
    const deniedActors = new Map([["non-member", other.id]]);
    const deniedRoles = ["reviewer", "finance", "branch_manager", "coordinator", "customer"];
    for (const [index, roleKey] of deniedRoles.entries()) {
      const user = await createUser(db, { phoneNumber: `+234801660000${index + 3}`, name: roleKey, roles: ["buyer"] });
      const invite = await createNeoWorkspaceInvitation(db, {
        ...ownerContext, invitedPhoneNumber: user.phoneNumber, roleKey,
        now: current.toISOString(), expiresAt: trial.trialEndsAt,
      });
      await acceptNeoWorkspaceInvitation(db, { actorUserId: user.id, token: invite.token, now: current.toISOString() });
      deniedActors.set(roleKey, user.id);
    }
    await assert.rejects(billing.change({ ...trialRequest, expectedDigest: "" }), { code: "confirmation_required" });
    const reviewedTrial = await billing.previewChange(trialRequest);
    assert.equal(reviewedTrial.plan.display_name, "Demo plan");
    assert.equal(reviewedTrial.plan.amount_minor_units, null);
    for (const [role, actorUserId] of deniedActors) {
      await assert.rejects(billing.previewChange({ ...trialRequest, actorUserId }), { code: "forbidden" }, `${role} cannot preview billing changes`);
      await assert.rejects(billing.change({ ...trialRequest, actorUserId, expectedDigest: reviewedTrial.expectedDigest }),
        { code: "forbidden" }, `${role} cannot confirm billing changes`);
      await assert.rejects(billing.readStatement(workspace.id, actorUserId), { code: "forbidden" }, `${role} cannot read billing statements`);
      await assert.rejects(billing.renderStatement(workspace.id, actorUserId), { code: "forbidden" }, `${role} cannot render billing statements`);
    }
    assert.equal(await billing.readStatement(workspace.id, owner.id), undefined);
    await assert.rejects(billing.change({
      ...trialRequest, expectedDigest: reviewedTrial.expectedDigest, transition: { ...trial, planVersionId: "demo-v2" },
    }), { code: "confirmation_required" });
    assert.equal((await confirmTestBillingChange(billing, trialRequest)).subscription.status, "trial");
    assert.equal((await confirmTestBillingChange(billing, trialRequest)).replay, true);
    await assert.rejects(confirmTestBillingChange(billing, { ...trialRequest, transition: { ...trial, planVersionId: "demo-v2" } }), { code: "conflict" });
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
    await assert.rejects(confirmTestBillingChange(billing, samePlanActivation), { code: "invalid_input" });
    assert.equal((await billing.readStatement(workspace.id, owner.id))?.active, true);
    current = new Date(trial.trialEndsAt);
    assert.equal((await billing.check(workspace.id, "messages")).allowed, false);
    await assert.rejects(confirmTestBillingChange(billing, samePlanActivation), { code: "invalid_input" });
    assert.equal((await billing.readStatement(workspace.id, owner.id))?.status, "trial");
    await confirmTestBillingChange(billing, { ...ownerContext, operationId: "convert", transition: { kind: "activate", planVersionId: "demo-v2", period } });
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
    const invite = await createNeoWorkspaceInvitation(db, {
      ...ownerContext, invitedPhoneNumber: other.phoneNumber, roleKey: "administrator", now: current.toISOString(), expiresAt: grace,
    });
    await acceptNeoWorkspaceInvitation(db, { actorUserId: other.id, token: invite.token, now: current.toISOString() });
    await assert.rejects(billing.issueSandboxInvoice({ ...ownerContext, actorUserId: other.id }), { code: "forbidden" });
    await assert.rejects(billing.reconcileSandboxReceipt({
      ...payment, actorUserId: other.id, payload: receipt("administrator-payment", 120000),
    }), { code: "forbidden" });
    const cancellation = { ...ownerContext, operationId: "stale-cancel", transition: { kind: "cancel" } } as const;
    const cancellationReview = await billing.previewChange(cancellation);
    assert.equal((await confirmTestBillingChange(billing, {
      ...ownerContext, actorUserId: other.id, operationId: "mark-overdue", transition: { kind: "overdue", graceEndsAt: grace },
    })).subscription.status, "grace");
    await assert.rejects(billing.change({ ...cancellation, expectedDigest: cancellationReview.expectedDigest }), { code: "confirmation_required" });
    const statement = await billing.renderStatement(workspace.id, other.id);
    assert.match(statement!, /Expanded plan/);
    assert.match(statement!, /120000 NGN/);
    assert.match(statement!, /<dd>Paid<\/dd>/);
    await assert.rejects(billing.renderStatement(otherWorkspace.id, owner.id), { code: "forbidden" });
    assert.equal((await billing.check(workspace.id, "storage_bytes")).allowed, true);
    current = new Date(grace);
    assert.equal((await billing.readStatement(workspace.id, owner.id))?.status, "overdue");
    assert.deepEqual(await billing.check(workspace.id, "storage_bytes"),
      { allowed: false, reason: "inactive_subscription", used: 5, limit: 10 });
    current = new Date(period.endsAt);
    for (const startsAt of [period.startsAt, "2030-01-15T00:00:00.000Z"]) {
      await assert.rejects(confirmTestBillingChange(billing, {
        ...ownerContext, operationId: "overlap", transition: { kind: "activate", planVersionId: "demo-v2", period: { ...nextPeriod, startsAt } },
      }), { code: "conflict" });
    }
    await confirmTestBillingChange(billing, { ...ownerContext, operationId: "renew-period", transition: { kind: "renew", period: nextPeriod } });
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
    await confirmTestBillingChange(billing, { ...ownerContext, operationId: "cancel-plan", transition: { kind: "cancel" } });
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
    await assert.rejects(confirmTestBillingChange(billing, activation), { code: "invalid_input" });
    await confirmTestBillingChange(billing, { ...ownerContext, operationId: "confirm-cancelled", transition: { kind: "cancel" } });
    await assert.rejects(confirmTestBillingChange(billing, activation), { code: "invalid_input" });
    assert.equal((await billing.readStatement(workspace.id, owner.id))?.status, "cancelled");
    await db.execute("UPDATE neo_billing_plan_versions SET enabled = TRUE WHERE id = 'demo-v2'");
    const reactivated = await confirmTestBillingChange(billing, activation);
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
