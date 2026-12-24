import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHmac } from "node:crypto";
import { after, afterEach, before, beforeEach, test } from "node:test";

import type { ManagedPausePoint } from "../src/neo-core/provider-lifecycle-reminder";
import { claimNextOutboxCommand, durableOutboxDispatchMarker } from "../src/shared/durable-queue";
import { testPostgresDatabaseUrl } from "../src/shared/db";
import { revokeFixtureAuthority } from "./support/provider-lifecycle-fixture";
import { createScenario, SCENARIO_SECRET, type Scenario } from "./support/provider-lifecycle-scenario";

/**
 * Acceptance over real processes: one API and independent workers with their own connections and caches, a
 * parent-controlled clock and pause points over IPC, and committed ledger rows as the count of starts.
 */

let scenario: Scenario;
before(async () => { scenario = await createScenario("processes"); });
after(async () => { await scenario?.close(); });

const running: { kill(): Promise<void> }[] = [];
beforeEach(async () => { await scenario.settleLeftovers(); });
afterEach(async () => { await Promise.all(running.splice(0).map((child) => child.kill())); });

type Processes = Awaited<ReturnType<typeof launch>>;

async function launch(role: "web" | "worker") {
  const child = spawn(process.execPath, ["--import", "tsx", "test/support/provider-lifecycle-process.ts"], {
    cwd: process.cwd(),
    env: {
      ...process.env, DATABASE_URL: testPostgresDatabaseUrl(), NEO_TEST_POSTGRES_SCHEMA: scenario.schema,
      AUTH_SESSION_SECRET: SCENARIO_SECRET, PROCESS_ROLE: role, NEO_FIXTURE_CLOCK_ISO: scenario.clock(),
      NEO_FIXTURE_RECEIPT_KEY: scenario.receiptPrivateKeyPem,
    },
    stdio: ["ignore", "pipe", "inherit", "ipc"],
  });
  const exited = new Promise<void>((done) => child.once("exit", () => done()));
  const port = await new Promise<number>((resolve, reject) => {
    let buffer = "";
    child.once("exit", (code) => reject(new Error(`The ${role} process exited ${code} before it was ready.`)));
    child.stdout!.on("data", (chunk: Buffer) => {
      buffer += chunk.toString();
      const ready = /^(?:WEB_READY (\d+)|WORKER_READY)$/m.exec(buffer);
      if (ready) resolve(Number(ready[1] ?? 0));
    });
  });
  const waiters: ((message: { type: string; point?: ManagedPausePoint }) => boolean)[] = [];
  child.on("message", (message: { type: string }) => {
    const index = waiters.findIndex((accept) => accept(message));
    if (index >= 0) waiters.splice(index, 1);
  });
  const next = (matches: (message: { type: string; point?: ManagedPausePoint }) => boolean) => within(
    new Promise<void>((done) => waiters.push((message) => matches(message) && (done(), true))), `${role} IPC reply`);
  const send = async (message: object) => {
    const acknowledged = next((reply) => reply.type === "ack");
    child.send(message);
    await acknowledged;
  };
  const processes = {
    port,
    /** Arm one pause; `paused` resolves when the process reaches it. */
    async arm(point: ManagedPausePoint) {
      const paused = next((message) => message.type === "paused" && message.point === point);
      paused.catch(() => undefined);
      await send({ type: "arm", point });
      return { paused };
    },
    release: () => send({ type: "release" }),
    sync: () => send({ type: "clock", iso: scenario.clock() }),
    async kill() {
      child.kill("SIGKILL");
      await exited;
    },
  };
  running.push(processes);
  return processes;
}

async function within<T>(work: Promise<T>, label: string, ms = 20_000): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([work, new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error(`Timed out waiting for ${label}.`)), ms);
    })]);
  } finally {
    clearTimeout(timer);
  }
}

async function until<T>(read: () => Promise<T>, done: (value: T) => boolean, label: string): Promise<T> {
  const deadline = Date.now() + 20_000;
  let value = await read();
  while (!done(value)) {
    assert.ok(Date.now() < deadline, `Timed out waiting for ${label}: ${JSON.stringify(value)}`);
    await new Promise((resolve) => setTimeout(resolve, 50));
    value = await read();
  }
  return value;
}

const settled = (commandId: string, statuses: string[]) => until(
  async () => (await scenario.command(commandId)).status, (status) => statuses.includes(status), `${statuses.join("/")}`);

const revokeConsent = (workspaceId: string) =>
  revokeFixtureAuthority(scenario.db, { workspaceId, actorUserId: scenario.admin.userId, authority: "execute" });

async function post(web: Processes, path: string, body: Record<string, unknown>) {
  const csrfToken = `${scenario.admin.sessionId}.${createHmac("sha256", SCENARIO_SECRET)
    .update(`csrf:${scenario.admin.sessionId}`).digest("base64url")}`;
  const response = await fetch(`http://127.0.0.1:${web.port}/internal/provider-lifecycle-fixture${path}`, {
    method: "POST", headers: { cookie: scenario.admin.cookie, "content-type": "application/json" },
    body: JSON.stringify({ csrfToken, ...body }),
  });
  return await response.json() as { ok: boolean; result?: Record<string, string>; status?: string; denial?: string };
}

/** A pinned reminder approved through the API process, in its own workspace. */
async function queued(web: Processes) {
  const workspaceId = await scenario.workspace();
  const { sessionId: _session, actorUserId: _actor, ...scope } = scenario.scope({ workspaceId });
  const input = scenario.reminder();
  const review = await post(web, "/reminder/review", {
    ...scope, input, summary: "Synthetic reminder review", expiresAt: scenario.at(scenario.offset + 600_000),
  });
  assert.equal(review.result?.status, "review", JSON.stringify(review));
  const confirmed = await post(web, "/reminder/confirm", {
    ...scope, input, approval: { id: review.result!.id, token: review.result!.token, eventId: `event-${scope.idempotencyKey}` },
  });
  assert.equal(confirmed.result?.status, "queued", JSON.stringify(confirmed));
  return { workspaceId, commandId: confirmed.result!.commandId };
}

const LEASE_AGE = 120_000;

/** Emergency target revoke, and the reviewed reopening under a new fence that later cases need. */
const revokeTarget = () => scenario.transition({ action: "revoke", reason: "incident" });
let reopenings = 0;
async function reopenTarget() {
  const revisionId = await scenario.publishRevision(String(100 + ++reopenings));
  await scenario.transition({ action: "resume", reason: "reviewed_release", revisionId });
}

test("a direct read paused before the final guard is refused when consent is withdrawn first", async () => {
  const web = await launch("web");
  const workspaceId = await scenario.workspace();
  const { sessionId: _session, actorUserId: _actor, ...scope } = scenario.scope({ workspaceId });
  const gate = await web.arm("before_read_guard");
  const read = post(web, "/calendar/read", { ...scope, calendarId: "synthetic-calendar" });
  await gate.paused;
  await revokeConsent(workspaceId);
  await web.release();
  assert.equal((await read).status, "refused");
  assert.equal(await scenario.attempts({ workspaceId }), 0);
});

test("a direct read paused before the final guard is refused when the target is revoked first", async () => {
  const web = await launch("web");
  const workspaceId = await scenario.workspace();
  const { sessionId: _session, actorUserId: _actor, ...scope } = scenario.scope({ workspaceId });
  const gate = await web.arm("before_read_guard");
  const read = post(web, "/calendar/read", { ...scope, calendarId: "synthetic-calendar" });
  await gate.paused;
  await within(revokeTarget(), "revocation while the read is held", 5_000);
  await web.release();
  assert.equal((await read).status, "refused");
  assert.equal(await scenario.attempts({ workspaceId }), 0);
  await reopenTarget();
});

for (const [change, point] of [
  ["consent", "before_mark"], ["consent", "after_mark"], ["target", "before_mark"], ["target", "after_mark"],
] as const) {
  for (const path of ["release", "kill and reclaim"] as const) {
    test(`${change} revoked while paused ${point.replace("_", " the ")}, then ${path}: zero starts`, async () => {
      const web = await launch("web");
      const { commandId, workspaceId } = await queued(web);
      const first = await launch("worker");
      const gate = await first.arm(point);
      await gate.paused;
      // The barrier is confirmed from the observed row, not from the worker's say-so.
      const held = await scenario.command(commandId);
      assert.equal(held.status, "processing");
      assert.equal(durableOutboxDispatchMarker(held) !== undefined, point === "after_mark");
      assert.equal(await scenario.attempts({ workspaceId }), 0);

      await (change === "consent" ? revokeConsent(workspaceId) : revokeTarget());
      if (path === "release") {
        await first.release();
      } else {
        await first.kill();
        scenario.advance(LEASE_AGE);
        await launch("worker");
      }
      const status = await settled(commandId, ["dead_letter", "reconciling", "cancelled", "completed"]);
      assert.equal(status, point === "before_mark" ? "dead_letter" : "reconciling");
      assert.equal(await scenario.attempts({ workspaceId }), 0);
      if (change === "target") await reopenTarget();
    });
  }
}

test("with the start first, revocation commits while the reply is held and the ledger shows one start", async () => {
  const web = await launch("web");
  const { commandId, workspaceId } = await queued(web);
  const worker = await launch("worker");
  const gate = await worker.arm("after_start");
  await gate.paused;
  assert.equal(await scenario.attempts({ workspaceId }), 1);

  await within(revokeConsent(workspaceId), "revocation while completion is held", 5_000);
  await within(scenario.transition({ action: "suspend", reason: "maintenance" }), "suspension while completion is held", 5_000);
  assert.equal((await scenario.command(commandId)).status, "processing");
  await worker.release();
  assert.equal(await settled(commandId, ["completed", "reconciling", "dead_letter"]), "completed");
  assert.equal(await scenario.attempts({ workspaceId }), 1);
  const selected = await scenario.db.queryOne<{ id: string }>(
    "SELECT selected_revision_id AS id FROM neo_provider_targets WHERE id = $1", [scenario.targetId]);
  await scenario.transition({ action: "resume", reason: "reviewed_release", revisionId: selected!.id });
});

test("with the start first, an emergency revoke commits while the reply is held and the ledger shows one start", async () => {
  const web = await launch("web");
  const { commandId, workspaceId } = await queued(web);
  const worker = await launch("worker");
  const gate = await worker.arm("after_start");
  await gate.paused;
  await within(revokeTarget(), "revocation while completion is held", 5_000);
  assert.equal((await scenario.command(commandId)).status, "processing");
  await worker.release();
  assert.equal(await settled(commandId, ["completed", "reconciling", "dead_letter"]), "completed");
  assert.equal(await scenario.attempts({ workspaceId }), 1);
  await reopenTarget();
});

test("a worker killed with the reply held is reclaimed without a second start and settles from the original receipt", async () => {
  const web = await launch("web");
  const { commandId, workspaceId } = await queued(web);
  const first = await launch("worker");
  const gate = await first.arm("after_start");
  await gate.paused;
  assert.equal(await scenario.attempts({ workspaceId }), 1);
  const marker = durableOutboxDispatchMarker(await scenario.command(commandId))!;
  await first.kill();

  scenario.advance(LEASE_AGE);
  await launch("worker");
  await settled(commandId, ["reconciling"]);
  await launch("worker"); // The killed worker restarts with a fresh cache.
  const reclaimed = await scenario.command(commandId);
  assert.equal(durableOutboxDispatchMarker(reclaimed)!.attempt, marker.attempt);
  assert.equal(await scenario.attempts({ workspaceId }), 1);

  await web.sync();
  const recovered = await post(web, `/reminder/${commandId}/recover`, { workspaceId, note: "reply lost with the worker" });
  assert.equal(recovered.result?.outcome, "succeeded", JSON.stringify(recovered));
  assert.equal((await scenario.command(commandId)).status, "completed");
  assert.equal(await scenario.attempts({ workspaceId }), 1);
});

test("application stop drains queued, held and marked work through the worker loop before an older worker", async () => {
  const web = await launch("web");
  const unsent = await queued(web);
  const first = await launch("worker");
  const beforeMark = await first.arm("before_mark");
  await beforeMark.paused;
  const marked = await queued(web);
  const second = await launch("worker");
  const afterMark = await second.arm("after_mark");
  await afterMark.paused;
  const pending = await queued(web);
  assert.equal((await scenario.command(pending.commandId)).status, "pending", "both workers are held");

  await scenario.setStop(true);
  const drainer = await launch("worker");
  await settled(pending.commandId, ["cancelled"]);
  await settled(unsent.commandId, ["cancelled"]);
  assert.equal((await scenario.command(marked.commandId)).status, "processing", "marked work waits for its deadline");

  scenario.advance(LEASE_AGE);
  await drainer.sync();
  await settled(marked.commandId, ["reconciling"]);
  // Each release resolves only after that worker's held pass has finished.
  await first.release();
  await second.release();

  assert.equal((await scenario.command(unsent.commandId)).status, "cancelled");
  assert.equal((await scenario.command(marked.commandId)).status, "reconciling");
  for (const { workspaceId } of [unsent, marked, pending]) assert.equal(await scenario.attempts({ workspaceId }), 0);
  const olderWorker = await claimNextOutboxCommand(scenario.db, "older-worker", {
    now: scenario.clock(), managedOutbox: { match: [], permitted: async () => true },
  });
  assert.equal(olderWorker, undefined, "no dispatch-eligible managed row or lease remains");
  await scenario.setStop(false);
});

test("a pin approved before revoke never starts after the target reopens under a new fence", async () => {
  const web = await launch("web");
  const old = await queued(web);
  await scenario.transition({ action: "revoke", reason: "incident" });
  const revisionId = await scenario.publishRevision("2");
  await scenario.transition({ action: "resume", reason: "reviewed_release", revisionId });
  await launch("worker");
  assert.equal(await settled(old.commandId, ["dead_letter", "completed", "reconciling"]), "dead_letter");
  assert.equal(await scenario.attempts({ workspaceId: old.workspaceId }), 0);

  await web.sync();
  const fresh = await queued(web);
  assert.equal(await settled(fresh.commandId, ["completed", "dead_letter", "reconciling"]), "completed");
  assert.equal(await scenario.attempts({ workspaceId: fresh.workspaceId }), 1);
});
