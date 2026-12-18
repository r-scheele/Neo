import { randomUUID } from "node:crypto";

import type { AppDatabase } from "../shared/db";
import {
  enqueueOutboxCommand, failOutboxCommand, isRetryablePostgresError, lockMessageClaim, NEO_PROCEDURE_STEP, TransientProviderError,
  type OutboxCommand,
} from "../shared/durable-queue";
import { executeDomainAction, PlatformActionExecutionError } from "../shared/platform/domain-actions";
import {
  claimDomainConfirmation, completeDomainConfirmation, createDomainConfirmation, domainConfirmationToken, getDomainConfirmation,
} from "../shared/platform/domain-confirmation";
import { evaluateDomainPolicy } from "../shared/platform/domain-policy";
import { DOMAIN_QUEUE_REGISTRATION_VERSION, defineDomainQueueRegistration } from "../shared/platform/domain-queue";
import { executeDomainReadStep } from "../shared/platform/domain-reads";
import {
  DOMAIN_REPLAY_REGISTRATION_SCHEMA_VERSION, PLATFORM_REPLAY_ARTIFACT_VERSION, replayDomainArtifact,
} from "../shared/platform/domain-replay";
import type { NeoWorkspacePermission } from "./membership";
import {
  compileNeoProcedure, encodeProcedure, NeoProcedureError, procedureDigest, procedureKey, validateProcedureValues,
  type CompiledProcedure, type ProcedureDomainRegistration, type ProcedureEvidence, type ProcedureStepContext,
} from "./procedure-definition";
import { assertNeoCoreTenantPayload, NeoTenantIsolationError, resolveNeoCoreTenantContext } from "./tenant-isolation";
import { insertNeoCoreAuditLog } from "./workspace-audit";

const QUEUE_DOMAIN = "neo-procedure";
const COMMAND_VERSION = "neo-procedure-commands-v1";
const REPLAY_VERSION = "neo-procedure-replay-v1";

type WorkspaceActor = { workspaceId: string; actorUserId: string };
type RunAccess = WorkspaceActor & { runId: string; sessionId: string };
type Status = "queued" | "paused" | "review" | "completed" | "blocked" | "failed";
type VersionRow = {
  id: string; workspace_id: string; domain: string; procedure_key: string; version_number: number;
  compiled_json: string; digest_sha256: string; deprecated_at: string | null;
};
type RunRow = {
  id: string; workspace_id: string; version_id: string; actor_user_id: string; session_id: string;
  inputs_json: string; evidence_json: string; next_step: number; status: Status; confirmation_id: string | null;
};
type Step = CompiledProcedure["plan"][number];
type ReplayPayload = { evidence: ProcedureEvidence[]; status: Status };

function refuse(): never {
  throw new NeoProcedureError("forbidden", "Procedure is unavailable for this caller.");
}

function missing(): never {
  throw new NeoProcedureError("not_found", "Procedure or run was not found.");
}

function integrity(): never {
  throw new NeoProcedureError("integrity", "Stored procedure version or run did not match its contract.");
}

function identity(value: string): string {
  if (typeof value !== "string" || !value.trim() || value.length > 200) {
    throw new NeoProcedureError("invalid_input", "Expected a bounded, non-empty identifier.");
  }
  return value;
}

function readCompiled(row: VersionRow): CompiledProcedure {
  if (procedureDigest(row.compiled_json) !== row.digest_sha256) integrity();
  const compiled = JSON.parse(row.compiled_json) as CompiledProcedure;
  if (compiled.definition.schemaVersion !== 1 || compiled.definition.domain !== row.domain ||
    compiled.definition.key !== row.procedure_key || encodeProcedure(compiled) !== row.compiled_json) integrity();
  return compiled;
}

function descriptor(row: VersionRow, compiled: CompiledProcedure) {
  const { key, domain, name, inputs } = compiled.definition;
  return { id: row.id, key, domain, name, inputs, outputs: compiled.outputShape, version: row.version_number, digest: row.digest_sha256 };
}

function sameShape(before: CompiledProcedure, after: CompiledProcedure): boolean {
  return encodeProcedure(before.definition.inputs) === encodeProcedure(after.definition.inputs) &&
    encodeProcedure(before.outputShape) === encodeProcedure(after.outputShape);
}

const latestSql = `SELECT * FROM neo_procedure_versions
  WHERE workspace_id = $1 AND domain = $2 AND procedure_key = $3 ORDER BY version_number DESC LIMIT 1`;

async function invalidateReview(db: AppDatabase, run: RunRow) {
  if (!run.confirmation_id) return;
  await db.execute(`UPDATE platform_pending_confirmations SET status = 'invalidated', updated_at = $1
    WHERE tenant_id = $2 AND id = $3 AND subject_type = 'neo_procedure_run' AND subject_id = $4
      AND status IN ('awaiting_confirmation', 'executing')`, [new Date().toISOString(), run.workspace_id, run.confirmation_id, run.id]);
}

async function audit(db: AppDatabase, actor: WorkspaceActor, id: string, event: string, after: object) {
  await insertNeoCoreAuditLog(db, actor.workspaceId, {
    actor: { actorType: "user", actorId: actor.actorUserId }, entityId: id, entityType: "neo_procedure",
    action: `neo.procedure.${event}`, before: null, after,
  });
}

async function workspaceLock(db: AppDatabase, workspaceId: string) {
  await db.queryOne("SELECT id FROM neo_workspaces WHERE id = $1 FOR NO KEY UPDATE", [workspaceId]);
}

async function lockExecutionAuthority(db: AppDatabase, actor: WorkspaceActor) {
  // Keep workspace, membership and role changes from racing a checkpoint transaction.
  await db.queryOne("SELECT id FROM neo_workspaces WHERE id = $1 FOR SHARE", [actor.workspaceId]);
  await db.queryOne(`SELECT m.id FROM neo_workspace_members m
    JOIN neo_workspace_roles r ON r.workspace_id = m.workspace_id AND r.id = m.role_id
    WHERE m.workspace_id = $1 AND m.user_id = $2 FOR SHARE OF m, r`, [actor.workspaceId, actor.actorUserId]);
}

async function loadVersion(db: AppDatabase, workspaceId: string, id: string): Promise<VersionRow> {
  return await db.queryOne<VersionRow>("SELECT * FROM neo_procedure_versions WHERE workspace_id = $1 AND id = $2", [workspaceId, id]) ?? missing();
}

async function loadRun(db: AppDatabase, access: RunAccess, lock = false): Promise<RunRow> {
  return await db.queryOne<RunRow>(`SELECT * FROM neo_procedure_runs
    WHERE workspace_id = $1 AND id = $2 AND actor_user_id = $3 AND session_id = $4 ${lock ? "FOR UPDATE" : ""}`,
  [access.workspaceId, access.runId, access.actorUserId, access.sessionId]) ?? missing();
}

function commandKey(runId: string, step: number, confirmationId: string | null) {
  return `procedure:${runId}:${step}:${confirmationId ?? "step"}`;
}

async function queueStep(db: AppDatabase, run: RunRow, confirmationId: string | null = null) {
  await enqueueOutboxCommand(db, {
    tenantId: run.workspace_id, domain: QUEUE_DOMAIN, commandContractVersion: COMMAND_VERSION, commandType: NEO_PROCEDURE_STEP,
    aggregateType: QUEUE_DOMAIN, aggregateId: run.id, payload: { step: run.next_step, confirmationId },
    provider: "internal", orderingSequence: 1,
    idempotencyKey: commandKey(run.id, run.next_step, confirmationId),
  });
}

function replay(row: VersionRow, compiled: CompiledProcedure, run: RunRow) {
  const binding = {
    tenantId: run.workspace_id, domain: row.domain, adapterVersion: compiled.contracts.adapter,
    actorId: run.actor_user_id, subjectId: run.id, sessionId: run.session_id,
  };
  return replayDomainArtifact({
    schemaVersion: DOMAIN_REPLAY_REGISTRATION_SCHEMA_VERSION, domain: row.domain, adapterVersion: compiled.contracts.adapter,
    codecs: {
      [REPLAY_VERSION]: {
        validate(payload: ReplayPayload) {
          if (!Array.isArray(payload.evidence) || payload.evidence.length !== run.next_step ||
            payload.evidence.length > compiled.plan.length ||
            (payload.status === "completed") !== (payload.evidence.length === compiled.plan.length)) integrity();
          for (const [index, fact] of payload.evidence.entries()) {
            const step = compiled.plan[index];
            if (step.tool !== fact.tool || (step.kind === "action") !== Boolean(fact.confirmationId)) integrity();
            validateProcedureValues(fact.values, compiled.definition.steps[step.tool].evidence);
          }
        },
        replay(payload: ReplayPayload) {
          const outputs = payload.status === "completed" ? Object.fromEntries(
            Object.entries(compiled.definition.outputs).map(([key, ref]) => [
              key, payload.evidence.find((fact) => fact.tool === ref.tool)!.values[ref.field],
            ]),
          ) : null;
          return { runId: run.id, version: descriptor(row, compiled), checkpoint: run.next_step, ...payload, outputs };
        },
      },
    },
  }, {
    ...binding, version: PLATFORM_REPLAY_ARTIFACT_VERSION, schemaVersion: REPLAY_VERSION,
    payload: { status: run.status, evidence: JSON.parse(run.evidence_json) as ProcedureEvidence[] },
  }, binding);
}

export function createNeoProcedureRegistry(registrations: {
  current: readonly ProcedureDomainRegistration[];
  historical?: readonly ProcedureDomainRegistration[];
}) {
  const directory = new Map<string, { current: ProcedureDomainRegistration; historical: ProcedureDomainRegistration[] }>();
  for (const registration of registrations.current) {
    const domain = registration.runtime.registration.domain;
    if (directory.has(domain)) throw new Error(`Multiple current procedure registrations for ${domain}.`);
    directory.set(domain, { current: registration, historical: [] });
  }
  for (const registration of registrations.historical ?? []) {
    const domain = registration.runtime.registration.domain;
    const versions = directory.get(domain);
    if (!versions) throw new Error(`Missing current procedure registration for ${domain}.`);
    versions.historical.push(registration);
  }

  function current(domain: string): ProcedureDomainRegistration {
    return directory.get(domain)?.current ?? missing();
  }

  function dispatch(row: VersionRow, compiled: CompiledProcedure): ProcedureDomainRegistration {
    const versions = directory.get(row.domain);
    if (!versions) return refuse();
    for (const registration of [versions.current, ...versions.historical]) {
      try {
        if (encodeProcedure(compileNeoProcedure(compiled.definition, registration)) === row.compiled_json) return registration;
      } catch (error) {
        if (error instanceof NeoProcedureError && error.code === "invalid_definition") continue;
        throw error;
      }
    }
    return refuse();
  }

  async function authorize(db: AppDatabase, actor: WorkspaceActor, compiled: CompiledProcedure, registration: ProcedureDomainRegistration) {
    const tenant = await resolveNeoCoreTenantContext(db, { ...actor, permission: "programme.read" });
    const latest = current(compiled.definition.domain);
    const { domain, policy } = compiled.definition;
    const permissions = new Set<NeoWorkspacePermission>();
    for (const step of compiled.plan) {
      if (!Object.hasOwn(latest.toolPermissions, step.tool) || !Object.hasOwn(latest.runtime.registration.tools, step.tool)) refuse();
      permissions.add(latest.toolPermissions[step.tool]);
      permissions.add(step.permission);
    }
    for (const permission of permissions) await resolveNeoCoreTenantContext(db, { ...actor, permission });
    for (const candidate of new Set([latest, registration])) {
      if (!Object.hasOwn(candidate.policies.policies, policy) ||
        !await evaluateDomainPolicy(candidate.policies, domain, policy, { db, tenant })) refuse();
    }
    return tenant;
  }

  async function loadExecution(db: AppDatabase, actor: WorkspaceActor, run: RunRow) {
    const row = await loadVersion(db, run.workspace_id, run.version_id);
    const compiled = readCompiled(row);
    const registration = dispatch(row, compiled);
    const tenant = await authorize(db, actor, compiled, registration);
    const context: ProcedureStepContext = {
      db, tenant, kind: "procedure", runId: run.id, sessionId: run.session_id,
      inputs: validateProcedureValues(JSON.parse(run.inputs_json), compiled.definition.inputs),
      evidence: replay(row, compiled, run).evidence,
      idempotencyKey: `procedure:${run.id}:${run.next_step}`,
    };
    return { row, compiled, registration, context, step: compiled.plan[run.next_step] };
  }

  async function checkStep(execution: Awaited<ReturnType<typeof loadExecution>>, step: Step) {
    const { compiled, registration, context } = execution;
    const domain = compiled.definition.domain;
    const latest = current(domain);
    for (const candidate of new Set([latest, registration])) {
      const definition = candidate.runtime.registration.tools[step.tool];
      if (!definition || definition.kind !== step.kind || !Object.hasOwn(candidate.runtime.authorizationPolicies, definition.authorization) ||
        !(await candidate.runtime.authorizationPolicies[definition.authorization]({ domain, tool: step.tool, definition, evidence: context })).allowed) refuse();
      for (const precondition of compiled.definition.preconditions) {
        if (!Object.hasOwn(candidate.preconditions.policies, precondition) ||
          !await evaluateDomainPolicy(candidate.preconditions, domain, precondition, context)) refuse();
      }
    }
  }

  async function reviewedPayload(execution: Awaited<ReturnType<typeof loadExecution>>, step: Step) {
    const { registration, context } = execution;
    const tool = registration.handlers[step.tool];
    if (tool.kind !== "action") integrity();
    const review = await tool.review(context);
    assertNeoCoreTenantPayload(review.payload, context.tenant);
    if (typeof review.summary !== "string" || !review.summary.trim() || review.summary.length > 1000) {
      throw new NeoProcedureError("invalid_input", "A bounded action review is required.");
    }
    return review;
  }

  async function runStep(db: AppDatabase, command: OutboxCommand<unknown, string>) {
    const payload = command.payload as { step: number; confirmationId: string | null } | null;
    if (!payload || !Number.isInteger(payload.step) ||
      (payload.confirmationId !== null && typeof payload.confirmationId !== "string") ||
      command.commandType !== NEO_PROCEDURE_STEP || command.aggregateType !== QUEUE_DOMAIN || command.provider !== "internal" ||
      command.idempotencyKey !== commandKey(command.aggregateId, payload.step, payload.confirmationId)) integrity();
    return db.transaction(async (tx) => {
      if (!await lockMessageClaim(tx, command)) return { response: { status: "skipped" } };
      const run = await tx.queryOne<RunRow>("SELECT * FROM neo_procedure_runs WHERE workspace_id = $1 AND id = $2 FOR UPDATE",
        [command.tenantId, command.aggregateId]);
      if (!run || run.status !== "queued" || run.next_step !== payload.step || run.confirmation_id !== payload.confirmationId) return { response: { status: "skipped" } };
      const actor = { workspaceId: run.workspace_id, actorUserId: run.actor_user_id };
      // Roll back handler writes while keeping the run and command claim locked for settlement.
      await tx.execute("SAVEPOINT procedure_step");
      try {
        if (command.attempts > command.maxAttempts) throw new TransientProviderError("Procedure step exhausted its attempts.");
        return await executeStep(tx, actor, run);
      } catch (error) {
        const retryable = error instanceof TransientProviderError || isRetryablePostgresError(error);
        if (retryable && command.attempts < command.maxAttempts) throw error;
        await tx.execute("ROLLBACK TO SAVEPOINT procedure_step");
        const refused = error instanceof NeoTenantIsolationError ||
          (error instanceof NeoProcedureError && error.code === "forbidden") ||
          (error instanceof PlatformActionExecutionError &&
            (error.stage === "authorization" || error.stage === "confirmation" || error.stage === "idempotency"));
        const status = refused ? "blocked" : "failed";
        await invalidateReview(tx, run);
        await tx.execute("UPDATE neo_procedure_runs SET confirmation_id = NULL, status = $1 WHERE id = $2", [status, run.id]);
        await audit(tx, actor, run.id, status, { step: run.next_step, confirmationId: run.confirmation_id, attempts: command.attempts });
        if (status === "failed") {
          const message = retryable ? "Procedure step exhausted its attempts." : "Procedure step failed.";
          await failOutboxCommand(tx, { ...command, commandType: NEO_PROCEDURE_STEP }, new Error(message));
        }
        return { response: { status } };
      }
    });
  }

  async function executeStep(tx: AppDatabase, actor: WorkspaceActor, run: RunRow) {
    await lockExecutionAuthority(tx, actor);
    const execution = await loadExecution(tx, actor, run);
    if (!execution.step) integrity();
    await checkStep(execution, execution.step);
    const { step, compiled, registration, context } = execution;
    const tool = registration.handlers[step.tool];
    const stepDefinition = compiled.definition.steps[step.tool];
    if (tool.kind === "action" && !run.confirmation_id) {
      await tx.execute("UPDATE neo_procedure_runs SET status = 'review' WHERE id = $1", [run.id]);
      return { response: { status: "review" } };
    }
    let values;
    if (tool.kind === "action") {
      if (!run.confirmation_id || !registration.confirmations) integrity();
      const confirmation = await getDomainConfirmation(tx, registration.confirmations, { tenantId: run.workspace_id, id: run.confirmation_id });
      if (confirmation.status !== "executing" || confirmation.actionType !== stepDefinition.confirmation ||
        confirmation.actorId !== run.actor_user_id || confirmation.subjectId !== run.id ||
        confirmation.sessionId !== run.session_id || confirmation.subjectType !== "neo_procedure_run") integrity();
      const review = await reviewedPayload(execution, step);
      if (encodeProcedure(confirmation.payload) !== encodeProcedure(review.payload) || confirmation.displayedSummary !== review.summary) {
        await invalidateReview(tx, run);
        await tx.execute("UPDATE neo_procedure_runs SET confirmation_id = NULL, status = 'review' WHERE id = $1", [run.id]);
        await audit(tx, actor, run.id, "review_invalidated", { step: run.next_step, confirmationId: confirmation.id });
        return { response: { status: "review" } };
      }
      context.confirmation = confirmation;
      values = (await executeDomainAction(registration.runtime, {
        tool: step.tool, evidence: context, execute: () => tool.execute(context),
        captureFact: (result) => validateProcedureValues(result, stepDefinition.evidence),
      })).fact;
      await completeDomainConfirmation(tx, registration.confirmations, { tenantId: run.workspace_id, id: confirmation.id, result: { runId: run.id, step: run.next_step } });
    } else {
      if (run.confirmation_id) integrity();
      const result = await executeDomainReadStep({
        registration: registration.runtime.registration,
        authorizationPolicies: {
          [step.authorization]: async () => {
            const decision = await registration.runtime.authorizationPolicies[step.authorization]({
              domain: compiled.definition.domain, tool: step.tool, definition: step, evidence: context,
            });
            return decision.allowed ? { allowed: true } as const : { allowed: false, blocker: "authorization_denied" } as const;
          },
        },
        handlers: { [step.tool]: async () => ({ status: "executed" as const, fact: await tool.execute(context) }) },
      }, { step, context, previousExecutions: [] });
      if (result.status === "blocked") refuse();
      if (result.status !== "executed") integrity();
      values = validateProcedureValues(result.fact, stepDefinition.evidence);
    }
    assertNeoCoreTenantPayload(values, context.tenant);
    const evidence = [...context.evidence, { tool: step.tool, values, ...(context.confirmation ? { confirmationId: context.confirmation.id } : {}) }];
    const next = run.next_step + 1;
    const status = next === compiled.plan.length ? "completed" : stepDefinition.checkpoint ? "paused" : "queued";
    await tx.execute(`UPDATE neo_procedure_runs SET evidence_json = $1, next_step = $2, status = $3, confirmation_id = NULL WHERE id = $4`,
      [encodeProcedure(evidence), next, status, run.id]);
    await audit(tx, actor, run.id, "step_completed", { versionId: run.version_id, tool: step.tool, status, confirmationId: context.confirmation?.id ?? null });
    if (status === "queued") await queueStep(tx, { ...run, next_step: next });
    return { response: { status } };
  }

  return {
    queue: defineDomainQueueRegistration({
      schemaVersion: DOMAIN_QUEUE_REGISTRATION_VERSION, domain: QUEUE_DOMAIN,
      commandContractVersion: COMMAND_VERSION, eventContractVersion: "neo-procedure-events-v1", inbox: {},
      outbox: {
        [NEO_PROCEDURE_STEP]: async (db, command) => {
          try { return await runStep(db, command); }
          catch (error) {
            if (error instanceof TransientProviderError || isRetryablePostgresError(error)) {
              throw new TransientProviderError("Procedure step needs a retry.");
            }
            throw new Error("Procedure step failed and its transaction rolled back.");
          }
        },
      },
    }),

    async preview(db: AppDatabase, actor: WorkspaceActor, domain: string, definition: unknown) {
      const tenant = await resolveNeoCoreTenantContext(db, { ...actor, permission: "programme.manage" });
      const compiled = compileNeoProcedure(definition, current(domain));
      const latest = await db.queryOne<VersionRow>(latestSql, [tenant.workspaceId, domain, compiled.definition.key]);
      return {
        digest: procedureDigest(encodeProcedure(compiled)), latestId: latest?.id ?? null,
        compatible: !latest || sameShape(readCompiled(latest), compiled),
      };
    },

    async publish(db: AppDatabase, actor: WorkspaceActor, input: { domain: string; definition: unknown; digest: string; latestId: string | null }) {
      return db.transaction(async (tx) => {
        const tenant = await resolveNeoCoreTenantContext(tx, { ...actor, permission: "programme.manage" });
        await workspaceLock(tx, tenant.workspaceId);
        const compiled = compileNeoProcedure(input.definition, current(input.domain));
        const canonical = encodeProcedure(compiled);
        const digest = procedureDigest(canonical);
        if (input.digest !== digest) throw new NeoProcedureError("stale_preview", "Review the compiled procedure before publishing.");
        const latest = await tx.queryOne<VersionRow>(latestSql, [tenant.workspaceId, input.domain, compiled.definition.key]);
        if (latest && !latest.deprecated_at && latest.digest_sha256 === digest) return descriptor(latest, readCompiled(latest));
        if ((latest?.id ?? null) !== input.latestId) throw new NeoProcedureError("stale_preview", "Review against the latest version before publishing.");
        if (latest && !sameShape(readCompiled(latest), compiled)) throw new NeoProcedureError("incompatible", "Changing procedure inputs or outputs requires a new procedure key.");
        const row = await tx.queryOne<VersionRow>(`INSERT INTO neo_procedure_versions
          (id, workspace_id, domain, procedure_key, version_number, compiled_json, digest_sha256, published_at)
          VALUES ($1, $2, $3, $4, $5, $6, $7, $8) RETURNING *`,
        [randomUUID(), tenant.workspaceId, input.domain, compiled.definition.key, (latest?.version_number ?? 0) + 1, canonical, digest, new Date().toISOString()]);
        if (!row) integrity();
        await audit(tx, actor, row.id, "published", { domain: row.domain, version: row.version_number, digest });
        return descriptor(row, compiled);
      });
    },

    async deprecate(db: AppDatabase, actor: WorkspaceActor, versionId: string) {
      await db.transaction(async (tx) => {
        const tenant = await resolveNeoCoreTenantContext(tx, { ...actor, permission: "programme.manage" });
        await workspaceLock(tx, tenant.workspaceId);
        const row = await loadVersion(tx, tenant.workspaceId, versionId);
        if (row.deprecated_at) return;
        await tx.execute("UPDATE neo_procedure_versions SET deprecated_at = $1 WHERE workspace_id = $2 AND id = $3",
          [new Date().toISOString(), tenant.workspaceId, versionId]);
        await audit(tx, actor, versionId, "deprecated", { version: row.version_number });
      });
    },

    async discover(db: AppDatabase, actor: WorkspaceActor, domain: string) {
      const tenant = await resolveNeoCoreTenantContext(db, { ...actor, permission: "programme.read" });
      const rows = await db.query<VersionRow>(`SELECT * FROM (
        SELECT DISTINCT ON (procedure_key) * FROM neo_procedure_versions WHERE workspace_id = $1 AND domain = $2
        ORDER BY procedure_key, version_number DESC
      ) AS latest WHERE deprecated_at IS NULL ORDER BY procedure_key`, [tenant.workspaceId, procedureKey(domain)]);
      const available = [];
      for (const row of rows) {
        const compiled = readCompiled(row);
        try {
          await authorize(db, actor, compiled, dispatch(row, compiled));
          available.push(descriptor(row, compiled));
        } catch (error) {
          if (!(error instanceof NeoTenantIsolationError) && !(error instanceof NeoProcedureError && error.code === "forbidden")) throw error;
        }
      }
      return available;
    },

    async start(db: AppDatabase, actor: WorkspaceActor, input: { versionId: string; requestKey: string; sessionId: string; inputs: unknown }) {
      return db.transaction(async (tx) => {
        const tenant = await resolveNeoCoreTenantContext(tx, { ...actor, permission: "programme.read" });
        const session = identity(input.sessionId);
        const request = identity(input.requestKey);
        await tx.queryOne("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))",
          [`neo-procedure-start:${encodeProcedure([tenant.workspaceId, actor.actorUserId, request])}`]);
        // Share with step workers while excluding publish, deprecate and workspace updates.
        await tx.queryOne("SELECT id FROM neo_workspaces WHERE id = $1 FOR SHARE", [tenant.workspaceId]);
        const version = await loadVersion(tx, tenant.workspaceId, input.versionId);
        const compiled = readCompiled(version);
        const registration = dispatch(version, compiled);
        await authorize(tx, actor, compiled, registration);
        const inputs = validateProcedureValues(input.inputs, compiled.definition.inputs);
        assertNeoCoreTenantPayload(inputs, tenant);
        const canonical = encodeProcedure(inputs);
        const duplicate = await tx.queryOne<RunRow>(`SELECT * FROM neo_procedure_runs
          WHERE workspace_id = $1 AND actor_user_id = $2 AND request_key = $3`, [tenant.workspaceId, actor.actorUserId, request]);
        if (duplicate) {
          if (duplicate.version_id !== version.id || duplicate.inputs_json !== canonical || duplicate.session_id !== session) {
            throw new NeoProcedureError("conflict", "Request key is already bound to another run.");
          }
          return replay(version, compiled, duplicate);
        }
        const latest = await tx.queryOne<VersionRow>(latestSql, [tenant.workspaceId, version.domain, version.procedure_key]);
        if (latest?.id !== version.id || version.deprecated_at) throw new NeoProcedureError("wrong_state", "Select a current procedure version.");
        const run = await tx.queryOne<RunRow>(`INSERT INTO neo_procedure_runs
          (id, workspace_id, version_id, actor_user_id, session_id, request_key, inputs_json)
          VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING *`,
        [randomUUID(), tenant.workspaceId, version.id, actor.actorUserId, session, request, canonical]);
        if (!run) integrity();
        await queueStep(tx, run);
        await audit(tx, actor, run.id, "started", { versionId: version.id });
        return replay(version, compiled, run);
      });
    },

    async resume(db: AppDatabase, access: RunAccess, checkpoint: number) {
      await db.transaction(async (tx) => {
        const run = await loadRun(tx, access, true);
        await loadExecution(tx, { actorUserId: access.actorUserId, workspaceId: access.workspaceId }, run);
        if (run.status !== "paused" || run.next_step !== checkpoint) {
          throw new NeoProcedureError("wrong_state", `Cannot resume a ${run.status} run at this checkpoint.`);
        }
        await tx.execute("UPDATE neo_procedure_runs SET status = 'queued' WHERE id = $1", [run.id]);
        await queueStep(tx, run);
      });
    },

    async review(db: AppDatabase, access: RunAccess) {
      return db.transaction(async (tx) => {
        const run = await loadRun(tx, access, true);
        const execution = await loadExecution(tx, { actorUserId: access.actorUserId, workspaceId: access.workspaceId }, run);
        const { compiled, registration, step } = execution;
        if (run.status !== "review" || !step || !registration.confirmations) {
          throw new NeoProcedureError("wrong_state", `Cannot review a run in state ${run.status}.`);
        }
        await checkStep(execution, step);
        const action = compiled.definition.steps[step.tool].confirmation;
        if (!action) integrity();
        const now = new Date();
        const existing = run.confirmation_id && await getDomainConfirmation(tx, registration.confirmations, { tenantId: run.workspace_id, id: run.confirmation_id });
        if (existing && existing.sessionId === run.session_id && existing.status === "awaiting_confirmation" && existing.expiresAt > now.toISOString()) {
          return { token: domainConfirmationToken(existing), summary: existing.displayedSummary, expiresAt: existing.expiresAt };
        }
        if (existing && existing.sessionId !== run.session_id) await invalidateReview(tx, run);
        const { payload, summary } = await reviewedPayload(execution, step);
        const expiresAt = new Date(now.getTime() + 10 * 60_000).toISOString();
        const { confirmation, token } = await createDomainConfirmation(tx, registration.confirmations, {
          tenantId: run.workspace_id, actorId: run.actor_user_id, sessionId: run.session_id, subjectType: "neo_procedure_run",
          subjectId: run.id, actionType: action, payload, displayedSummary: summary, expiresAt,
          idempotencyKey: `procedure-review:${run.id}:${run.next_step}:${randomUUID()}`, supersedeScope: "subject_action",
        });
        await tx.execute("UPDATE neo_procedure_runs SET confirmation_id = $1 WHERE id = $2", [confirmation.id, run.id]);
        return { token, summary, expiresAt };
      });
    },

    async confirm(db: AppDatabase, access: RunAccess, token: string, confirmationEventId: string) {
      await db.transaction(async (tx) => {
        const run = await loadRun(tx, access, true);
        const actor = { actorUserId: access.actorUserId, workspaceId: access.workspaceId };
        const execution = await loadExecution(tx, actor, run);
        const { step, registration } = execution;
        if (run.status !== "review" || !step || !run.confirmation_id || !registration.confirmations) {
          throw new NeoProcedureError("wrong_state", "Run is not awaiting this confirmation.");
        }
        await checkStep(execution, step);
        const confirmation = await getDomainConfirmation(tx, registration.confirmations, { tenantId: run.workspace_id, id: run.confirmation_id });
        if (token !== domainConfirmationToken(confirmation)) refuse();
        await claimDomainConfirmation(tx, registration.confirmations, {
          tenantId: run.workspace_id, actorId: run.actor_user_id, subjectId: run.id, sessionId: run.session_id,
          token, confirmationEventId: identity(confirmationEventId),
        });
        await tx.execute("UPDATE neo_procedure_runs SET status = 'queued' WHERE id = $1", [run.id]);
        await queueStep(tx, run, confirmation.id);
        await audit(tx, actor, run.id, "confirmed", { step: run.next_step, confirmationId: confirmation.id });
      });
    },

    async replay(db: AppDatabase, access: RunAccess) {
      const run = await loadRun(db, access);
      const { row, compiled } = await loadExecution(db, { actorUserId: access.actorUserId, workspaceId: access.workspaceId }, run);
      return replay(row, compiled, run);
    },
  };
}
