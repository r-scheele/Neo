import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";

import { createUser } from "../src/commerce/commerce";
import { createNeoBrowserFixtureRuntime, type NeoBrowserFixtureAdapter } from "../src/neo-core/browser-runtime";
import { acceptNeoWorkspaceInvitation, createNeoWorkspaceInvitation } from "../src/neo-core/membership";
import { listNeoWorkspaceAuditEvents, verifyNeoWorkspaceAuditChain } from "../src/neo-core/workspace-audit";
import { createNeoWorkspace } from "../src/neo-core/workspaces";
import { openDatabase, runMigrations, testPostgresDatabaseUrl } from "../src/shared/db";
import { claimNextOutboxCommand, runDurableWorkerOnce } from "../src/shared/durable-queue";
import { createBrowserFixture } from "./support/neo-browser-fixture";

test("browser fixture controls, durable checkpoints and verification", async (t) => {
  const url = testPostgresDatabaseUrl();
  const schema = `neo_test_${randomUUID().replaceAll("-", "")}`;
  const db = openDatabase(url, { schema, dropSchemaOnClose: true });
  t.after(() => db.close());
  await runMigrations(db);

  const owner = await createUser(db, { phoneNumber: "+2348017100001", name: "Fixture Owner" });
  const other = await createUser(db, { phoneNumber: "+2348017100002", name: "Other Owner" });
  const workspace = await createNeoWorkspace(db, { actorUserId: owner.id, name: "Fixture Operations", environment: "test" });
  const foreign = await createNeoWorkspace(db, { actorUserId: other.id, name: "Other Operations", environment: "test" });
  const live = await createNeoWorkspace(db, { actorUserId: owner.id, name: "Live Operations", environment: "production" });
  const actor = { actorUserId: owner.id, workspaceId: workspace.id };
  const fixture = { workspaceId: workspace.id, origin: "http://127.0.0.1:9481", credentialRef: "fixture-form" };
  let enabled = true;
  let time = Date.now();
  const now = () => new Date(time);
  const calls: string[] = [];
  const receipts = new Set<string>();
  let uncertainSubmit = false;
  const execute: NeoBrowserFixtureAdapter["execute"] = async ({ phase, runId }) => {
    calls.push(phase);
    if (phase === "submit") {
      assert.ok(!receipts.has(runId), "a submission may only be executed once");
      receipts.add(runId);
      if (uncertainSubmit) throw new Error("synthetic-private-text");
    }
    return phase !== "verify" || receipts.has(runId);
  };
  const cfg = { environment: "test" as const, enabled: () => enabled, fixture, adapter: { execute }, now };
  const service = createNeoBrowserFixtureRuntime(db, cfg);
  const unusedHandlers = { inbox: () => { throw Error("unexpected inbox event"); }, outbox: () => { throw Error("unexpected outbox command"); } };
  const tick = (runtime = service, conn = db) => runDurableWorkerOnce(conn, {
    ...unusedHandlers, browserStep: runtime.browserStep,
  }, { now: now().toISOString() });
  const request = (requestId: string) => ({
    requestId, origin: fixture.origin, credentialRef: fixture.credentialRef, stepLimit: 6, costLimit: 8, timeLimitMs: 120_000,
  });
  const begin = (key: string) => service.start(actor, request(key));
  const approval = (id: string, token: string) => service.confirm(actor, id, { token, sessionId: "session-A", eventId: "confirmed-A" });

  await t.test("rejects off-fixture targets, escalated credentials, production and other actors", async () => {
    for (const origin of ["http://127.0.0.1:9482", "http://127.0.0.1:9481@127.0.0.1:9482", "file:///fixture", "https://example.invalid"]) {
      await assert.rejects(service.start(actor, { ...request("refused"), origin }), { code: "invalid_input" });
    }
    await assert.rejects(service.start(actor, { ...request("refused"), credentialRef: "other-credential" }), { code: "invalid_input" });
    await assert.rejects(service.start(actor, { ...request("refused"), stepLimit: 0 }), { code: "invalid_input" });
    await assert.rejects(service.start({ workspaceId: foreign.id, actorUserId: other.id }, request("refused")), { code: "forbidden" });
    const production = createNeoBrowserFixtureRuntime(db, { ...cfg, fixture: { ...fixture, workspaceId: live.id } });
    await assert.rejects(production.start({ ...actor, workspaceId: live.id }, request("refused")), { code: "forbidden" });
    assert.equal(calls.length, 0);
  });

  await t.test("an administrator member of the same workspace cannot start or control the owner's run", async () => {
    const admin = await createUser(db, { phoneNumber: "+2348017100003", name: "Fixture Administrator" });
    const invitation = await createNeoWorkspaceInvitation(db, {
      ...actor, invitedPhoneNumber: "+2348017100003", roleKey: "administrator",
      now: now().toISOString(), expiresAt: new Date(time + 3_600_000).toISOString(),
    });
    await acceptNeoWorkspaceInvitation(db, { actorUserId: admin.id, token: invitation.token, now: now().toISOString() });
    const member = { actorUserId: admin.id, workspaceId: workspace.id };
    const run = await begin("owner-only");
    await assert.rejects(service.start(member, request("member-own")), { code: "forbidden" });
    await assert.rejects(service.get(member, run.id), { code: "forbidden" });
    await assert.rejects(service.preview(member, run.id, "session-M"), { code: "forbidden" });
    await assert.rejects(service.takeover(member, run.id), { code: "forbidden" });
    await assert.rejects(service.handback(member, run.id), { code: "forbidden" });
    await assert.rejects(service.stop(member, run.id), { code: "forbidden" });
    assert.equal((await service.get(actor, run.id)).status, "queued");
    await service.stop(actor, run.id);
    await tick();
    assert.equal(calls.length, 0);
  });

  await t.test("handoff, claim recovery, exact confirmation and verified receipt", async () => {
    const [first, retry] = await Promise.all([begin("completed"), begin("completed")]);
    assert.equal(first.id, retry.id);
    await assert.rejects(service.start(actor, { ...request("completed"), costLimit: 1 }), { code: "conflict" });

    assert.equal((await runDurableWorkerOnce(db, unusedHandlers, { now: now().toISOString() })).outbox, undefined);
    assert.equal((await service.takeover(actor, first.id)).status, "human_control");
    await tick();
    assert.equal(calls.length, 0);
    assert.equal((await service.handback(actor, first.id)).status, "queued");
    const abandoned = await claimNextOutboxCommand(db, "interrupted-worker", {
      now: now().toISOString(), browserWorkspaceId: workspace.id,
    });
    assert.equal(abandoned?.attempts, 1);
    assert.equal((await tick()).outbox, undefined);
    time += 30_001;

    const recoveredDb = openDatabase(url, { schema, dropSchemaOnClose: false });
    try {
      const recovered = createNeoBrowserFixtureRuntime(recoveredDb, cfg);
      await tick(recovered, recoveredDb);
      assert.equal((await recovered.get(actor, first.id)).status, "awaiting_confirmation");
    } finally {
      await recoveredDb.close();
    }
    await assert.rejects(service.get({ ...actor, actorUserId: other.id }, first.id), { code: "forbidden" });
    assert.equal((await tick()).outbox, undefined);
    assert.deepEqual(calls, ["inspect"]);

    const superseded = await service.preview(actor, first.id, "session-A");
    const review = await service.preview(actor, first.id, "session-A");
    await assert.rejects(approval(first.id, superseded.token));
    await assert.rejects(service.confirm(actor, first.id, {
      sessionId: "session-B", token: review.token, eventId: "wrong-session",
    }), { code: "binding_mismatch" });
    await assert.rejects(approval(first.id, "forged"), { code: "invalid_token" });
    await approval(first.id, review.token);
    await assert.rejects(approval(first.id, review.token), { code: "conflict" });
    uncertainSubmit = true;
    await tick();
    assert.equal((await service.get(actor, first.id)).checkpoint, "verify");
    assert.deepEqual(calls, ["inspect", "submit"]);
    // Lose another worker after the submit checkpoint, before it reads the receipt.
    const receiptClaim = await claimNextOutboxCommand(db, "interrupted-verifier", {
      now: now().toISOString(), browserWorkspaceId: workspace.id,
    });
    assert.equal(receiptClaim?.attempts, 1);
    time += 30_001;
    await tick();
    uncertainSubmit = false;
    const done = await service.get(actor, first.id);
    assert.equal(done.status, "verified");
    assert.equal(done.receipt, first.id);
    assert.equal(done.stepsUsed, 3);
    assert.equal(done.costUsed, 4);
    assert.deepEqual(calls, ["inspect", "submit", "verify"]);

    const audit = (await listNeoWorkspaceAuditEvents(db, { ...actor, limit: 50 }))
      .filter((event) => event.subjectId === first.id);
    for (const action of ["takeover", "handback", "recovered", "confirmed", "submit_uncertain", "verified"]) {
      assert.ok(audit.some((event) => event.action === `neo.browser.${action}`), action);
    }
    assert.equal((await verifyNeoWorkspaceAuditChain(db, actor)).valid, true);
    assert.doesNotMatch(JSON.stringify(audit), /synthetic-private-text|fixture-form|confirm:neo-browser/);
  });

  await t.test("stop, kill switch, deadline and separate step and cost limits fail closed", async () => {
    const stopped = await begin("stop");
    await service.stop(actor, stopped.id);
    const before = calls.length;
    await tick();
    assert.equal((await service.get(actor, stopped.id)).status, "stopped");
    const killed = await begin("killed");
    enabled = false;
    await tick();
    assert.equal((await service.get(actor, killed.id)).status, "blocked");
    await assert.rejects(begin("disabled"), { code: "blocked" });
    enabled = true;
    const expired = await service.start(actor, { ...request("expired"), timeLimitMs: 1 });
    time += 2;
    await tick();
    assert.equal((await service.get(actor, expired.id)).failure, "unavailable");
    assert.equal(calls.length, before);

    for (const limits of [{ stepLimit: 1 }, { costLimit: 2 }, { stepLimit: 2, costLimit: 3 }]) {
      const limited = await service.start(actor, { ...request(randomUUID()), ...limits });
      await tick();
      const review = await service.preview(actor, limited.id, "session-A");
      await approval(limited.id, review.token);
      await tick();
      const result = await service.get(actor, limited.id);
      assert.equal(result.failure, "budget");
      assert.equal(result.stepsUsed, 1);
      assert.equal(receipts.has(limited.id), false);
      assert.equal((await db.queryOne(
        "SELECT status FROM platform_pending_confirmations WHERE tenant_id = $1 AND subject_id = $2",
        [workspace.id, limited.id],
      ))?.status, "completed");
    }
  });

  await t.test("worker stops waiting on an adapter that never responds", async () => {
    const stalled = createNeoBrowserFixtureRuntime(db, {
      ...cfg,
      adapter: { execute: () => new Promise(() => undefined) },
    });
    const run = await stalled.start(actor, { ...request("stalled"), timeLimitMs: 1_000 });
    await tick(stalled);
    const result = await stalled.get(actor, run.id);
    assert.equal(result.status, "blocked");
    assert.equal(result.stepsUsed, 1);
    assert.equal(result.failure, "fixture_unverified");
  });

  const evidenceDir = process.env.NEO_BROWSER_FIXTURE_EVIDENCE;
  if (evidenceDir) {
    await t.test("real Chromium fixture form and verified receipt, with off-origin requests refused", async () => {
      const browser = await createBrowserFixture(fixture, evidenceDir);
      try {
        const real = createNeoBrowserFixtureRuntime(db, { ...cfg, adapter: browser });
        const run = await real.start(actor, request("chromium"));
        await tick(real);
        assert.equal(browser.submissions(), 0);
        const review = await real.preview(actor, run.id, "session-A");
        await real.confirm(actor, run.id, { sessionId: "session-A", token: review.token, eventId: "test-confirmed" });
        await tick(real);
        await tick(real);
        assert.equal((await real.get(actor, run.id)).receipt, run.id);
        assert.equal(browser.submissions(), 1);

        browser.enableRedirect();
        const redirected = await real.start(actor, request("redirect-refused"));
        await tick(real);
        assert.equal((await real.get(actor, redirected.id)).status, "blocked");
        assert.equal(browser.deniedOriginRequests(), 0);

        browser.revokeCredential();
        const revoked = await real.start(actor, request("credential-revoked"));
        await tick(real);
        assert.equal((await real.get(actor, revoked.id)).status, "blocked");
        assert.equal(browser.submissions(), 1);
      } finally {
        await browser.close();
      }
    });
  }
});
