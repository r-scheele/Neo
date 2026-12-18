import assert from "node:assert/strict";
import test from "node:test";

import { createUser } from "../src/commerce/commerce";
import { acceptNeoWorkspaceInvitation, createNeoWorkspaceInvitation, suspendNeoWorkspaceMember } from "../src/neo-core/membership";
import { compileNeoProcedure, type ProcedureDefinition, type ProcedureDomainRegistration } from "../src/neo-core/procedure-definition";
import { createNeoProcedureRegistry } from "../src/neo-core/procedure-registry";
import { listNeoWorkspaceAuditEvents } from "../src/neo-core/workspace-audit";
import { createNeoWorkspace } from "../src/neo-core/workspaces";
import { openTestDatabase, runMigrations, type AppDatabase } from "../src/shared/db";
import { runDurableWorkerOnce, TransientProviderError } from "../src/shared/durable-queue";
import { createDomainQueueDirectory, dispatchDomainOutbox } from "../src/shared/platform/domain-queue";
import type { VersionedContractId } from "../src/shared/platform/domain-tools";

function adapter(domain: string, version: VersionedContractId = "procedure-tools-v1") {
  const state = { visible: true, ready: true, revision: 1, reads: 0, actions: 0, fail: false };
  const registration: ProcedureDomainRegistration = {
    runtime: {
      registration: {
        domain, adapterVersion: version, registryVersion: version,
        tools: {
          lookup: { kind: "read", dependencies: [], authorization: "read", confirmation: "none", idempotency: "none", resultSchemaVersion: "lookup-result-v1" },
          finalize: { kind: "action", dependencies: ["lookup"], authorization: "write", confirmation: "review", idempotency: "durable", resultSchemaVersion: "finalize-result-v1" },
        },
      },
      authorizationPolicies: {
        read: () => ({ allowed: true }),
        write: ({ evidence }) => evidence.inputs.reference !== "forbidden" ? { allowed: true } : { allowed: false, code: "forbidden", message: "Domain target denied." },
      },
      confirmationPolicies: {
        review: ({ evidence }) => {
          assert.equal(evidence.confirmation?.status, "executing");
          assert.equal(evidence.confirmation?.subjectId, evidence.runId);
          return { allowed: true };
        },
      },
      idempotencyPolicies: {
        durable: ({ evidence }) => {
          assert.equal(evidence.idempotencyKey, `procedure:${evidence.runId}:1`);
          return { allowed: true };
        },
      },
    },
    toolPermissions: { lookup: "programme.read", finalize: "programme.manage" },
    handlers: {
      lookup: {
        kind: "read",
        async execute({ inputs }) {
          state.reads++;
          return { match: `${domain}:${inputs.reference}` };
        },
      },
      finalize: {
        kind: "action", confirmation: "finalize_record",
        async review({ evidence }) {
          const match = evidence[0].values.match;
          return { summary: `Finalize ${match} at revision ${state.revision}`, payload: { match, revision: state.revision } };
        },
        async execute({ db, evidence, tenant, idempotencyKey }) {
          state.actions++;
          await db.execute("INSERT INTO procedure_test_effect (id, workspace_id) VALUES ($1, $2)", [idempotencyKey, tenant.workspaceId]);
          if (state.fail) throw new TransientProviderError("Test interruption after writing");
          return { receipt: `${version}:${evidence[0].values.match}` };
        },
      },
    },
    policies: {
      schemaVersion: "neo-domain-policy-registration-v1", domain, policyVersion: "procedure-policy-v1",
      policies: { enabled: ({ tenant }) => state.visible && tenant.environment === "test" },
    },
    preconditions: {
      schemaVersion: "neo-domain-policy-registration-v1", domain, policyVersion: "procedure-preconditions-v1",
      policies: { ready: () => state.ready },
    },
    confirmations: {
      schemaVersion: "neo-domain-confirmation-registration-v1", domain, actionContractVersion: "procedure-actions-v1",
      codecs: {
        finalize_record: {
          payloadSchemaVersion: "procedure-review-payload-v1",
          validate(payload) {
            assert.ok(payload && typeof payload === "object" && "match" in payload && "revision" in payload);
            assert.equal(typeof payload.match, "string");
            assert.equal(typeof payload.revision, "number");
          },
        },
      },
    },
  };
  return { registration, state };
}

function definition(domain: string): ProcedureDefinition {
  return {
    schemaVersion: 1, domain, key: "check_and_finalize", name: "Check and finalize",
    inputs: { reference: "string" }, outputs: { receipt: { tool: "finalize", field: "receipt" } },
    policy: "enabled", preconditions: ["ready"], allowedTools: ["lookup", "finalize"], entryTools: ["finalize"],
    steps: {
      lookup: { evidence: { match: "string" }, checkpoint: true, confirmation: null },
      finalize: { evidence: { receipt: "string" }, checkpoint: false, confirmation: "finalize_record" },
    },
  };
}

const code = (expected: string) => (error: unknown) =>
  typeof error === "object" && error !== null && "code" in error && error.code === expected;

test("compiles registered dependencies and refuses invalid, unregistered, cyclic or cross-domain declarations", () => {
  const { registration } = adapter("homes");
  const value = definition("homes");
  assert.deepEqual(compileNeoProcedure(value, registration).plan.map((step) => step.tool), ["lookup", "finalize"]);
  assert.throws(() => compileNeoProcedure({ ...value, script: "arbitrary" }, registration), code("invalid_definition"));
  assert.throws(() => compileNeoProcedure({ ...value, entryTools: ["toString"] }, registration), code("invalid_definition"));
  assert.throws(() => compileNeoProcedure({ ...value, entryTools: ["commerce.finalize"] }, registration), code("invalid_definition"));
  assert.throws(() => compileNeoProcedure(definition("commerce"), registration), code("invalid_definition"));
  assert.throws(() => compileNeoProcedure({ ...value, policy: "missing" }, registration), code("invalid_definition"));
  assert.throws(() => compileNeoProcedure({ ...value, preconditions: ["missing"] }, registration), code("invalid_definition"));
  assert.throws(() => compileNeoProcedure({ ...value, allowedTools: ["finalize"] }, registration), code("invalid_definition"));
  assert.throws(() => compileNeoProcedure({
    ...value, steps: { ...value.steps, finalize: { ...value.steps.finalize, confirmation: null } },
  }, registration), code("invalid_definition"));
  assert.throws(() => compileNeoProcedure(value, { ...registration, confirmations: undefined }), code("invalid_definition"));
  assert.throws(() => compileNeoProcedure({
    ...value, outputs: { receipt: { tool: "lookup", field: "undeclared" } },
  }, registration), code("invalid_definition"));
  registration.runtime.registration.tools.lookup.dependencies = ["finalize"];
  assert.throws(() => compileNeoProcedure(value, registration), code("tool_dependency_cycle"));
});

type Registry = ReturnType<typeof createNeoProcedureRegistry>;

async function setup(db: AppDatabase) {
  await runMigrations(db);
  await db.execute("CREATE TABLE procedure_test_effect (id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL)");
  const owner = await createUser(db, { phoneNumber: "+2348017600001", name: "Procedure Owner", roles: ["merchant_owner"] });
  const workspace = await createNeoWorkspace(db, { actorUserId: owner.id, name: "Procedure Workspace", environment: "test" });
  return { workspaceId: workspace.id, actorUserId: owner.id };
}

async function publish(registry: Registry, db: AppDatabase, actor: Awaited<ReturnType<typeof setup>>, definition: ProcedureDefinition) {
  const preview = await registry.preview(db, actor, definition.domain, definition);
  return registry.publish(db, actor, { domain: definition.domain, definition, ...preview });
}

async function tick(registry: Registry, db: AppDatabase, options: { now?: string; afterHandler?: () => void } = {}) {
  const queues = createDomainQueueDirectory(registry.queue);
  const result = await runDurableWorkerOnce(db, {
    inbox: () => assert.fail("Unexpected inbox event"),
    outbox: (command) => dispatchDomainOutbox(db, queues, command) as Promise<{ response: unknown }>,
  }, options);
  assert.ok(result.outbox, "expected a durable outbox command");
  return result.outbox;
}

test("pins versions, resumes across adapter replacement, confirms exact changes and replays without execution in two domains", async () => {
  const db = openTestDatabase();
  try {
    const actor = await setup(db);
    const homes = adapter("homes");
    const commerce = adapter("commerce");
    const registry = createNeoProcedureRegistry([homes.registration, commerce.registration]);
    const original = definition("homes");
    const first = await publish(registry, db, actor, original);
    assert.deepEqual(await publish(registry, db, actor, original), first);
    await assert.rejects(db.execute("UPDATE neo_procedure_versions SET version_number = 42 WHERE id = $1", [first.id]), /immutable/);
    await assert.rejects(db.execute("DELETE FROM neo_procedure_versions WHERE id = $1", [first.id]), /immutable/);

    const request = { versionId: first.id, requestKey: "home-check", sessionId: "channel-session", inputs: { reference: "item-1" } };
    const run = await registry.start(db, actor, request);
    assert.equal((await registry.start(db, actor, request)).runId, run.runId);
    await assert.rejects(registry.start(db, actor, { ...request, inputs: { reference: "changed" } }), code("conflict"));
    const access = { ...actor, runId: run.runId, sessionId: request.sessionId };
    assert.deepEqual((await tick(registry, db)).response, { status: "paused" });
    assert.equal((await registry.replay(db, access)).status, "paused");
    assert.equal(homes.state.reads, 1);
    assert.equal(homes.state.actions, 0);

    const homesV2 = adapter("homes", "procedure-tools-v2");
    const restarted = createNeoProcedureRegistry([homesV2.registration, homes.registration, commerce.registration]);
    const second = await publish(restarted, db, actor, { ...original, name: "Check and finalize v2" });
    assert.equal(second.version, 2);
    assert.deepEqual(await restarted.discover(db, actor, "homes"), [second]);
    await assert.rejects(restarted.start(db, actor, { ...request, requestKey: "old-version" }), code("wrong_state"));
    const incompatible = { ...original, inputs: { reference: "number" as const } };
    assert.equal((await restarted.preview(db, actor, "homes", incompatible)).compatible, false);
    await assert.rejects(publish(restarted, db, actor, incompatible), code("incompatible"));
    await assert.rejects(restarted.publish(db, actor, {
      domain: "homes", definition: original, digest: "a".repeat(64), latestId: second.id,
    }), code("stale_preview"));

    await restarted.deprecate(db, actor, first.id);
    await assert.rejects(restarted.resume(db, access, 0), code("wrong_state"));
    await restarted.resume(db, access, 1);
    assert.deepEqual((await tick(restarted, db)).response, { status: "review" });
    const review = await restarted.review(db, access);
    assert.equal(review.summary, "Finalize homes:item-1 at revision 1");
    assert.equal((await restarted.review(db, access)).token, review.token);
    await assert.rejects(restarted.confirm(db, { ...access, sessionId: "wrong" }, review.token, "event-1"), code("not_found"));
    await assert.rejects(restarted.confirm(db, access, review.token + "x", "event-1"), code("forbidden"));
    await restarted.confirm(db, access, review.token, "event-1");
    homes.state.revision++;
    assert.deepEqual((await tick(restarted, db)).response, { status: "review" });
    assert.equal(homes.state.actions, 0);

    const refreshed = await restarted.review(db, access);
    assert.notEqual(refreshed.token, review.token);
    assert.match(refreshed.summary, /revision 2$/);
    await restarted.confirm(db, access, refreshed.token, "event-2");
    await assert.rejects(restarted.confirm(db, access, refreshed.token, "event-2"), code("wrong_state"));
    homes.state.fail = true;
    assert.equal((await tick(restarted, db)).status, "retry");
    assert.equal((await db.query("SELECT * FROM procedure_test_effect")).length, 0);
    homes.state.fail = false;
    const retryDate = () => new Date(Date.now() + 600_000).toISOString();
    const crash = await tick(restarted, db, { now: retryDate(), afterHandler: () => { throw new TransientProviderError("Test interruption after checkpoint commit"); } });
    assert.equal(crash.status, "retry");
    assert.equal((await db.query("SELECT * FROM procedure_test_effect")).length, 1);
    const recoveryTime = new Date(Date.parse(crash.nextAttemptAt) + 1000).toISOString();
    assert.deepEqual((await tick(restarted, db, { now: recoveryTime })).response, { status: "skipped" });

    const replay = await restarted.replay(db, access);
    assert.deepEqual(replay.outputs, { receipt: "procedure-tools-v1:homes:item-1" });
    assert.deepEqual(replay.version, first);
    assert.deepEqual(await restarted.replay(db, access), replay);
    assert.equal(homes.state.actions, 2);
    assert.equal(homes.state.reads, 1);
    assert.equal(homesV2.state.actions, 0);
    assert.equal(homesV2.state.reads, 0);
    const events = await listNeoWorkspaceAuditEvents(db, actor);
    assert.ok(events.some((event) => event.action === "neo.procedure.confirmed" && event.subjectId === run.runId));
    assert.ok(events.some((event) => event.action === "neo.procedure.step_completed" && event.subjectId === run.runId));
    assert.ok(!JSON.stringify(events).includes(refreshed.token));

    const commerceVersion = await publish(restarted, db, actor, definition("commerce"));
    const other = await restarted.start(db, actor, { ...request, versionId: commerceVersion.id, requestKey: "commerce-check" });
    const otherAccess = { ...access, runId: other.runId };
    await tick(restarted, db);
    await restarted.resume(db, otherAccess, 1);
    await tick(restarted, db);
    const commerceReview = await restarted.review(db, otherAccess);
    await restarted.confirm(db, otherAccess, commerceReview.token, "event-3");
    await tick(restarted, db);
    assert.deepEqual((await restarted.replay(db, otherAccess)).outputs, { receipt: "procedure-tools-v1:commerce:item-1" });
    assert.equal(commerce.state.actions, 1);
    await restarted.deprecate(db, actor, second.id);
    assert.deepEqual(await restarted.discover(db, actor, "homes"), []);
    assert.deepEqual(await restarted.replay(db, access), replay);
  } finally {
    await db.close();
  }
});

test("filters tenant, policy and permissions and reauthorizes before executing queued work", async () => {
  const db = openTestDatabase();
  try {
    const owner = await setup(db);
    const other = await createWorkspaceActor("+2348017600002", "Other Workspace");
    const { registration, state } = adapter("homes");
    const registry = createNeoProcedureRegistry([registration]);
    const version = await publish(registry, db, owner, definition("homes"));
    const request = { versionId: version.id, requestKey: "restricted", sessionId: "channel-session", inputs: { reference: "item-2" } };

    assert.deepEqual(await registry.discover(db, other, "homes"), []);
    await assert.rejects(registry.start(db, other, request), code("not_found"));
    const coordinator = await member("+2348017600003", "coordinator");
    assert.deepEqual(await registry.discover(db, coordinator.actor, "homes"), []);
    await assert.rejects(registry.start(db, coordinator.actor, request), code("forbidden"));
    state.visible = false;
    assert.deepEqual(await registry.discover(db, owner, "homes"), []);
    await assert.rejects(registry.start(db, owner, request), code("forbidden"));
    state.visible = true;
    await assert.rejects(registry.start(db, owner, { ...request, inputs: { reference: 5 } }), code("invalid_input"));

    const administrator = await member("+2348017600004", "administrator");
    const current = adapter("homes", "procedure-tools-v2");
    current.registration.toolPermissions.finalize = "payment.manage";
    const changedAuthority = createNeoProcedureRegistry([current.registration, registration]);
    assert.deepEqual(await changedAuthority.discover(db, administrator.actor, "homes"), []);
    await assert.rejects(changedAuthority.start(db, administrator.actor, request), code("forbidden"));
    const run = await registry.start(db, administrator.actor, request);
    const access = { ...administrator.actor, runId: run.runId, sessionId: request.sessionId };
    await assert.rejects(registry.replay(db, { ...other, runId: run.runId, sessionId: request.sessionId }), code("not_found"));
    await assert.rejects(registry.replay(db, { ...access, actorUserId: owner.actorUserId }), code("not_found"));
    await suspendNeoWorkspaceMember(db, { ...owner, memberId: administrator.memberId });
    assert.deepEqual((await tick(registry, db)).response, { status: "blocked" });
    assert.equal(state.reads, 0);

    const ownRun = await registry.start(db, owner, request);
    const ownAccess = { ...access, actorUserId: owner.actorUserId, runId: ownRun.runId };
    state.ready = false;
    assert.deepEqual((await tick(registry, db)).response, { status: "blocked" });
    assert.equal((await registry.replay(db, ownAccess)).status, "blocked");
    assert.equal(state.reads, 0);
    assert.equal(state.actions, 0);

    state.ready = true;
    const denied = await registry.start(db, owner, {
      ...request, requestKey: "denied-target", inputs: { reference: "forbidden" },
    });
    await tick(registry, db);
    await registry.resume(db, { ...ownAccess, runId: denied.runId }, 1);
    assert.deepEqual((await tick(registry, db)).response, { status: "blocked" });
    assert.equal(state.actions, 0);

    async function createWorkspaceActor(phoneNumber: string, name: string) {
      const user = await createUser(db, { phoneNumber, name, roles: ["merchant_owner"] });
      const workspace = await createNeoWorkspace(db, { actorUserId: user.id, name, environment: "test" });
      return { workspaceId: workspace.id, actorUserId: user.id };
    }

    async function member(phoneNumber: string, roleKey: string) {
      const user = await createUser(db, { phoneNumber, name: roleKey, roles: ["merchant_owner"] });
      const invitation = await createNeoWorkspaceInvitation(db, {
        ...owner, invitedPhoneNumber: phoneNumber, roleKey, expiresAt: new Date(Date.now() + 600_000).toISOString(),
      });
      const { member } = await acceptNeoWorkspaceInvitation(db, { actorUserId: user.id, token: invitation.token });
      return { memberId: member.id, actor: { workspaceId: owner.workspaceId, actorUserId: user.id } };
    }
  } finally {
    await db.close();
  }
});
