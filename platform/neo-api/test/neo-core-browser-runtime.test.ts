import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { createServer } from "node:http";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";

import { createUser } from "../src/commerce/commerce";
import { createNeoBrowserFixtureRuntime, type NeoBrowserFixtureAdapter } from "../src/neo-core/browser-runtime";
import { acceptNeoWorkspaceInvitation, createNeoWorkspaceInvitation } from "../src/neo-core/membership";
import { listNeoWorkspaceAuditEvents, verifyNeoWorkspaceAuditChain } from "../src/neo-core/workspace-audit";
import { createNeoWorkspace } from "../src/neo-core/workspaces";
import { openDatabase, runMigrations, testPostgresDatabaseUrl } from "../src/shared/db";
import { claimNextOutboxCommand, runDurableWorkerOnce } from "../src/shared/durable-queue";
import { createBrowserFixture } from "./support/neo-browser-fixture";

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}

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
  async function readyToSubmit(key: string, timeLimitMs = 120_000) {
    const run = await service.start(actor, { ...request(key), timeLimitMs });
    await tick();
    const review = await service.preview(actor, run.id, "session-A");
    await approval(run.id, review.token);
    return run.id;
  }
  const claim = (worker: string) => claimNextOutboxCommand(db, worker, {
    now: now().toISOString(), browserWorkspaceId: workspace.id,
  });
  const auditAction = (id: string, action: string) => db.queryOne(
    "SELECT id FROM neo_workspace_audit_events WHERE workspace_id = $1 AND subject_id = $2 AND action = $3",
    [workspace.id, id, `neo.browser.${action}`],
  );
  const invalidateApproval = (id: string) => db.execute(
    "UPDATE platform_pending_confirmations SET status = 'cancelled' WHERE tenant_id = $1 AND subject_id = $2",
    [workspace.id, id],
  );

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

    for (const limits of [{ stepLimit: 1 }, { costLimit: 2 }, { stepLimit: 2, costLimit: 3 }, { costLimit: 3 }]) {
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

  await t.test("worker refuses attempts beyond the command limit with budget still available", async () => {
    const run = await begin("attempt-limit");
    const first = await claim("lost-attempt");
    assert.equal(first?.aggregateId, run.id);
    await db.execute("UPDATE outbox_commands SET max_attempts = 1 WHERE id = $1", [first!.id]);
    time += 30_001;
    const before = calls.length;
    await tick();
    const result = await service.get(actor, run.id);
    assert.equal(result.failure, "attempt_limit");
    assert.equal(result.stepsUsed, 0);
    assert.equal(calls.length, before);
  });

  await t.test("worker rechecks the confirmation before calling submit", async () => {
    const id = await readyToSubmit("revoked-before-submit");
    await invalidateApproval(id);
    await tick();
    assert.equal((await service.get(actor, id)).failure, "confirmation");
    assert.equal(receipts.has(id), false);
  });

  await t.test("worker rechecks the confirmation before accepting a receipt", async () => {
    const id = await readyToSubmit("revoked-during-verify");
    await tick();
    const revoked = createNeoBrowserFixtureRuntime(db, { ...cfg, adapter: {
      async execute(input) {
        await invalidateApproval(id);
        return await execute(input);
      },
    } });
    await tick(revoked);
    assert.equal((await service.get(actor, id)).failure, "confirmation");
    assert.equal(await auditAction(id, "verified"), undefined);
  });

  for (const afterSubmit of [false, true]) {
    await t.test(`worker crash ${afterSubmit ? "after" : "before"} submit recovers without another submission`, async () => {
      const id = await readyToSubmit(`crash-${afterSubmit}`);
      const command = await claim("crashed-worker");
      assert.equal(command?.aggregateId, id);
      let transactions = 0;
      const crashDb = new Proxy(db, {
        get(target, property) {
          if (property !== "transaction") return Reflect.get(target, property);
          return async (fn: Parameters<typeof db.transaction>[0]) => {
            if (++transactions === 2 && afterSubmit) {
              return await target.transaction(async (tx) => {
                await fn(tx);
                throw new Error("worker crashed");
              });
            }
            const result = await target.transaction(fn);
            if (transactions === 1 && !afterSubmit) throw new Error("worker crashed");
            return result;
          };
        },
      });
      const crashed = createNeoBrowserFixtureRuntime(crashDb, cfg);
      await assert.rejects(crashed.browserStep.execute(command!), /worker crashed/);
      assert.equal((await service.get(actor, id)).checkpoint, "verify");
      assert.equal(receipts.has(id), afterSubmit);
      time += 30_001;
      const before = calls.length;
      await tick();
      assert.deepEqual(calls.slice(before), ["verify"]);
      assert.equal((await service.get(actor, id)).status, afterSubmit ? "verified" : "blocked");
      assert.ok(await auditAction(id, "recovered"));
    });
  }

  for (const control of ["stop", "takeover"] as const) {
    await t.test(`${control} wins while another worker is inside the adapter`, async () => {
      const entered = deferred<AbortSignal>();
      const release = deferred<boolean>();
      const worker = createNeoBrowserFixtureRuntime(db, { ...cfg, adapter: {
        async execute({ signal }) {
          entered.resolve(signal);
          return await release.promise;
        },
      } });
      const run = await worker.start(actor, request(`active-${control}`));
      const working = tick(worker);
      try {
        const signal = await Promise.race([entered.promise, delay(1_500)]);
        assert.ok(signal, "the worker reached the adapter");
        // Takeover from a separate runtime instance exercises the database fence.
        const operator = control === "stop" ? worker : service;
        const result = await Promise.race([operator[control](actor, run.id), delay(1_500)]);
        assert.equal(result?.status, control === "stop" ? "stopped" : "human_control");
        assert.equal(signal.aborted, control === "stop");
        if (control === "stop") await working;
        release.resolve(true);
        await working;
        assert.equal((await service.get(actor, run.id)).status, result?.status);
        assert.ok(await auditAction(run.id, "adapter_result_discarded"));
      } finally {
        release.resolve(false);
        await working;
      }
    });
  }

  await t.test("a replacement lease wins and the same claim cannot start twice", async () => {
    const entered = deferred<void>();
    const release = deferred<boolean>();
    let starts = 0;
    const worker = createNeoBrowserFixtureRuntime(db, { ...cfg, adapter: {
      async execute() {
        starts++;
        entered.resolve();
        return await release.promise;
      },
    } });
    const run = await begin("lease-replacement");
    const first = await claim("stale-worker");
    assert.equal(first?.aggregateId, run.id);
    const working = worker.browserStep.execute(first!);
    try {
      await entered.promise;
      await worker.browserStep.execute(first!);
      assert.equal(starts, 1);
      time += 30_001;
      await tick();
      release.resolve(false);
      await working;
      assert.equal((await service.get(actor, run.id)).status, "awaiting_confirmation");
      assert.ok(await auditAction(run.id, "adapter_result_discarded"));
      await service.stop(actor, run.id);
    } finally {
      release.resolve(false);
      await working;
    }
  });

  await t.test("current refuses an expired lease before another worker claims it", async () => {
    const run = await begin("expired-unreclaimed-lease");
    const command = await claim("expired-worker");
    assert.ok(command?.leaseExpiresAt);
    assert.equal(command.aggregateId, run.id);
    time = Date.parse(command.leaseExpiresAt);
    await service.browserStep.execute(command);
    assert.equal((await service.get(actor, run.id)).stepsUsed, 0);
    assert.equal(await auditAction(run.id, "inspect_reserved"), undefined);
    await service.stop(actor, run.id);
    await tick();
  });

  for (const { origin, path, method } of [
    { origin: "http://127.0.0.1:9482", path: "form", method: "GET" },
    { origin: "file:///private", path: "form", method: "GET" },
    { origin: "http://user@127.0.0.1:9481", path: "form", method: "GET" },
    { origin: fixture.origin, path: "submit", method: "POST" },
    { origin: fixture.origin, path: "receipt", method: "GET" },
  ]) {
    await t.test(`runtime denies ${method} ${origin}/${path} even if the adapter reports success`, async () => {
      const unsafe = createNeoBrowserFixtureRuntime(db, { ...cfg, adapter: {
        async execute({ request, runId }) {
          await request(`${origin}/${path}?run=${runId}`, { method }).catch(() => undefined);
          return true;
        },
      } });
      const run = await unsafe.start(actor, request(randomUUID()));
      await tick(unsafe);
      assert.equal((await service.get(actor, run.id)).failure, "navigation_blocked");
      assert.ok(await auditAction(run.id, "navigation_blocked"));
    });
  }

  async function assertUncertain(id: string, status: "blocked" | "stopped" | "human_control") {
    const run = await service.get(actor, id);
    assert.equal(run.status, status);
    assert.equal(run.failure, "submit_uncertain");
    assert.equal(run.checkpoint, "verify");
    assert.equal(run.receipt, null);
    const events = await db.query<{ metadata_json: string }>(
      "SELECT metadata_json FROM neo_workspace_audit_events WHERE subject_id = $1 AND action = 'neo.browser.submit_uncertain'",
      [id],
    );
    assert.equal(events.length, 1);
    assert.equal(JSON.parse(events[0]!.metadata_json).attemptedPhase, "submit");
    const review = await db.queryOne<{ status: string; result_json: string }>(
      "SELECT status, result_json FROM platform_pending_confirmations WHERE tenant_id = $1 AND subject_id = $2",
      [workspace.id, id],
    );
    assert.equal(review?.status, status === "human_control" ? "executing" : "completed");
    if (status !== "human_control") {
      assert.deepEqual(JSON.parse(review!.result_json), { status, receipt: null, failure: "submit_uncertain" });
    }
  }

  await t.test("a submit whose adapter window has closed never starts or records uncertainty", async () => {
    const id = await readyToSubmit("closed-before-start", 1_000);
    let reserved = false;
    const closingDb = new Proxy(db, {
      get(target, property) {
        if (property !== "transaction") return Reflect.get(target, property);
        return async (fn: Parameters<typeof db.transaction>[0]) => {
          const result = await target.transaction(fn);
          if (!reserved) {
            reserved = true;
            time += 1_000;
          }
          return result;
        };
      },
    });
    const before = calls.length;
    await tick(createNeoBrowserFixtureRuntime(closingDb, cfg));
    assert.equal(calls.length, before);
    assert.equal((await service.get(actor, id)).failure, "unavailable");
    assert.equal(await auditAction(id, "submit_uncertain"), undefined);
  });

  await t.test("submit transport and settlement with a loopback fixture", async (t) => {
    const operatorDb = openDatabase(url, { schema, dropSchemaOnClose: false });
    const operator = createNeoBrowserFixtureRuntime(operatorDb, cfg);
    t.after(() => operatorDb.close());
    const hits: string[] = [];
    const server = createServer((incoming, response) => {
      hits.push(`${incoming.method} ${new URL(incoming.url!, fixture.origin).pathname}`);
      if (incoming.headers.accept === "application/x-test") {
        response.setHeader("x-observed-headers", JSON.stringify(incoming.headers));
      }
      response.end(incoming.headers.accept === "application/x-large" ? "x".repeat(64 * 1024 + 1) : "ok");
    });
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(9481, "127.0.0.1", resolve);
    });
    t.after(() => new Promise<void>((resolve) => server.close(() => resolve())));

    const workerWith = (execute: NeoBrowserFixtureAdapter["execute"], connection = db) =>
      createNeoBrowserFixtureRuntime(connection, { ...cfg, adapter: { execute } });
    const submit = ({ request, runId }: Parameters<NeoBrowserFixtureAdapter["execute"]>[0]) =>
      request(`${fixture.origin}/submit?run=${runId}`, { method: "POST", body: "fixture" });

    await t.test("takeover on a second connection refuses the adapter's later POST", async () => {
      const id = await readyToSubmit("takeover-before-post");
      const entered = deferred<AbortSignal>();
      const release = deferred<void>();
      let refused = false;
      const worker = workerWith(async (input) => {
        entered.resolve(input.signal);
        await release.promise;
        refused = await submit(input).then(() => false, (error) => error.code === "blocked");
        return true;
      });
      const before = hits.length;
      const working = tick(worker);
      try {
        const signal = await Promise.race([entered.promise, delay(1_500)]);
        assert.ok(signal);
        assert.equal((await operator.takeover(actor, id)).status, "human_control");
        assert.equal(signal.aborted, false);
      } finally {
        release.resolve();
        await working;
      }
      assert.equal(refused, true);
      assert.deepEqual(hits.slice(before), []);
      assert.equal(await auditAction(id, "submit_uncertain"), undefined);
      assert.ok(await auditAction(id, "adapter_result_discarded"));
      await operator.stop(actor, id);
    });

    for (const action of ["stop", "takeover"] as const) {
      await t.test(`${action} after a POST preserves uncertainty without submitting again`, async () => {
        const id = await readyToSubmit(`${action}-after-post`);
        const posted = deferred<void>();
        const release = deferred<void>();
        const worker = workerWith(async (input) => {
          await submit(input);
          posted.resolve();
          await release.promise;
          return true;
        });
        const before = hits.length;
        const working = tick(worker);
        try {
          assert.equal(await Promise.race([posted.promise.then(() => true), delay(1_500)]), true);
          const result = await operator[action](actor, id);
          assert.equal(result.failure, "submit_uncertain");
          assert.equal(result.receipt, null);
          await assertUncertain(id, action === "stop" ? "stopped" : "human_control");
        } finally {
          release.resolve();
          await working;
        }
        assert.ok(await auditAction(id, "adapter_result_discarded"));
        if (action === "takeover") {
          await operator.handback(actor, id);
          await tick(workerWith(async ({ request, runId, phase }) => {
            assert.equal(phase, "verify");
            return (await request(`${fixture.origin}/receipt?run=${runId}`)).ok;
          }));
          const verified = await service.get(actor, id);
          assert.equal(verified.receipt, id);
          assert.equal(verified.failure, null);
        } else {
          assert.equal((await tick(worker)).outbox, undefined);
        }
        assert.deepEqual(hits.slice(before), action === "stop" ? ["POST /submit"] : ["POST /submit", "GET /receipt"]);
      });
    }

    await t.test("Stop commits after the transport re-check and before the POST", async () => {
      const id = await readyToSubmit("stop-after-recheck");
      let transactions = 0;
      const racingDb = new Proxy(db, {
        get(target, property) {
          if (property !== "transaction") return Reflect.get(target, property);
          return async (fn: Parameters<typeof db.transaction>[0]) => {
            const result = await target.transaction(fn);
            if (++transactions === 2) await operator.stop(actor, id);
            return result;
          };
        },
      });
      const before = hits.length;
      await tick(workerWith(async (input) => (await submit(input)).ok, racingDb));
      assert.deepEqual(hits.slice(before), ["POST /submit"]);
      await assertUncertain(id, "stopped");
      assert.ok(await auditAction(id, "adapter_result_discarded"));
    });

    await t.test("worker crash after a fixture POST records uncertainty and only checks the receipt", async () => {
      const id = await readyToSubmit("crash-after-post");
      const command = await claim("crashed-after-post");
      assert.ok(command?.leaseExpiresAt);
      assert.equal(command.aggregateId, id);
      const before = hits.length;
      let posted = false;
      const crashDb = new Proxy(db, {
        get(target, property) {
          if (property !== "transaction") return Reflect.get(target, property);
          return async (fn: Parameters<typeof db.transaction>[0]) => {
            if (posted) throw new Error("worker crashed before settlement");
            return await target.transaction(fn);
          };
        },
      });
      const crashed = workerWith(async (input) => {
        posted = (await submit(input)).ok;
        return posted;
      }, crashDb);

      await assert.rejects(crashed.browserStep.execute(command), /worker crashed before settlement/);
      assert.deepEqual(hits.slice(before), ["POST /submit"]);
      const pending = await db.queryOne<{ submit_pending: boolean }>(
        "SELECT submit_pending FROM neo_browser_runs WHERE id = $1",
        [id],
      );
      assert.equal(pending?.submit_pending, true);

      time = Date.parse(command.leaseExpiresAt) + 1;
      const recoverySteps: Array<{ phase: string; failure: string | null }> = [];
      const recovered = await tick(workerWith(async ({ phase, request, runId }) => {
        const run = await service.get(actor, runId);
        recoverySteps.push({ phase, failure: run.failure });
        return (await request(`${fixture.origin}/receipt?run=${runId}`)).ok;
      }));
      assert.equal(recovered.outbox?.aggregateId, id);
      assert.deepEqual(recoverySteps, [{ phase: "verify", failure: "submit_uncertain" }]);
      assert.ok(await auditAction(id, "submit_uncertain"));
      assert.equal((await service.get(actor, id)).receipt, id);
      assert.deepEqual(hits.slice(before), ["POST /submit", "GET /receipt"]);
    });

    await t.test("discard after a submit lease expires preserves uncertainty until receipt recovery", async () => {
      const id = await readyToSubmit("submit-lease-expires");
      const command = await claim("expiring-submit");
      assert.ok(command?.leaseExpiresAt);
      const before = hits.length;
      const worker = workerWith(async (input) => {
        await submit(input);
        time = Date.parse(command.leaseExpiresAt!);
        return true;
      });
      await worker.browserStep.execute(command);
      const discarded = await service.get(actor, id);
      assert.equal(discarded.status, "queued");
      assert.equal(discarded.failure, "submit_uncertain");
      assert.equal(discarded.receipt, null);
      assert.ok(await auditAction(id, "adapter_result_discarded"));
      time++;
      const recovery = await tick(workerWith(async ({ request, runId }) =>
        (await request(`${fixture.origin}/receipt?run=${runId}`)).ok));
      assert.equal(recovery.outbox?.aggregateId, id);
      assert.equal((await service.get(actor, id)).receipt, id);
      assert.deepEqual(hits.slice(before), ["POST /submit", "GET /receipt"]);
    });

    await t.test("one reservation cannot send a second submit request", async () => {
      const id = await readyToSubmit("repeated-post");
      const before = hits.length;
      let refused = false;
      await tick(workerWith(async (input) => {
        await submit(input);
        refused = await submit(input).then(() => false, (error) => error.code === "blocked");
        return true;
      }));
      assert.equal(refused, true);
      assert.deepEqual(hits.slice(before), ["POST /submit"]);
      await service.stop(actor, id);
      await tick();
    });

    for (const reason of ["approval expiry", "kill switch"] as const) {
      await t.test(`successful POST is uncertain when final settlement sees ${reason}`, async () => {
        const id = await readyToSubmit(`final-refusal-${reason.replace(" ", "-")}`);
        const before = hits.length;
        const worker = workerWith(async (input) => {
          await submit(input);
          if (reason === "kill switch") enabled = false;
          else await operatorDb.execute("UPDATE platform_pending_confirmations SET expires_at = $1 WHERE subject_id = $2",
            [now().toISOString(), id]);
          return true;
        });
        try {
          await tick(worker);
          await assertUncertain(id, "blocked");
          assert.equal(await auditAction(id, "submit_reported"), undefined);
          assert.equal((await tick(worker)).outbox, undefined);
          assert.deepEqual(hits.slice(before), ["POST /submit"]);
        } finally {
          enabled = true;
        }
      });
    }

    await t.test("late adapter requests after timeout never reach the fixture", async () => {
      const id = await readyToSubmit("late-post", 1_000);
      time += 750;
      const release = deferred<void>();
      const late = deferred<boolean>();
      const worker = workerWith(async (input) => {
        await release.promise;
        late.resolve(await submit(input).then(() => false, () => true));
        return true;
      });
      const before = hits.length;
      await tick(worker);
      release.resolve();
      assert.equal(await late.promise, true);
      assert.deepEqual(hits.slice(before), []);
      await assertUncertain(id, "blocked");
    });

    await t.test("transport forwards only fixture headers and caps the response body", async () => {
      const run = await begin("transport-limits");
      let observed: Record<string, string> | undefined;
      let rejected = false;
      await tick(workerWith(async ({ request, runId }) => {
        const url = `${fixture.origin}/form?run=${runId}`;
        const response = await request(url, { headers: { Accept: "application/x-test", Cookie: "private=value",
          "X-Fixture-Authorization": "synthetic", "X-Untrusted": "blocked" } });
        observed = JSON.parse(response.headers.get("x-observed-headers")!);
        rejected = await request(url, { headers: { Accept: "application/x-large" } }).then(() => false, () => true);
        return true;
      }));
      assert.equal(observed?.["x-fixture-authorization"], "synthetic");
      assert.equal(observed?.cookie, undefined);
      assert.equal(observed?.["x-untrusted"], undefined);
      assert.equal(rejected, true);
      await service.stop(actor, run.id);
    });
  });

  await t.test("a timed-out submit stays uncertain and a late success can only be audited", async () => {
    const id = await readyToSubmit("late-submit", 1_000);
    time += 750;
    const release = deferred<boolean>();
    let aborted = false;
    let verifies = 0;
    const worker = createNeoBrowserFixtureRuntime(db, { ...cfg, adapter: {
      async execute({ phase, signal }) {
        if (phase === "verify") verifies++;
        signal.addEventListener("abort", () => { aborted = true; }, { once: true });
        return await release.promise;
      },
    } });
    await tick(worker);
    assert.equal(aborted, true);
    assert.equal((await service.get(actor, id)).status, "blocked");
    assert.equal((await service.get(actor, id)).failure, "submit_uncertain");
    assert.equal((await service.get(actor, id)).checkpoint, "verify");
    assert.ok(await auditAction(id, "adapter_aborted"));
    assert.ok(await auditAction(id, "submit_uncertain"));
    assert.equal(await auditAction(id, "adapter_late_result"), undefined);
    release.resolve(true);
    for (let attempt = 0; attempt < 50 && !await auditAction(id, "adapter_late_result"); attempt++) await delay(20);
    assert.ok(await auditAction(id, "adapter_late_result"));
    assert.equal(await auditAction(id, "submit_reported"), undefined);
    assert.equal((await tick(worker)).outbox, undefined);
    assert.equal(verifies, 0);
    assert.equal((await service.get(actor, id)).receipt, null);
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
        assert.equal((await real.get(actor, redirected.id)).failure, "navigation_blocked");
        assert.ok(await auditAction(redirected.id, "navigation_blocked"));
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
