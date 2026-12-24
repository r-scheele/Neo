import type { AppDatabase } from "../shared/db";
import type { AppEnv } from "../shared/env";
import { NEO_PROVIDER_CAPABILITY, type OutboxCommand } from "../shared/durable-queue";
import {
  bindProviderCapability, providerCapabilityCommandReference,
  type CapabilityRequest, type RegistryPin,
} from "../shared/platform/domain-capability-provider";
import { CapabilityValidationError } from "../shared/platform/domain-capability-contract";
import {
  defineDomainQueueRegistration, type DomainQueueRegistration,
} from "../shared/platform/domain-queue";
import { insertFixtureAttemptStart, readFixtureAttemptReceipt } from "./provider-fixture-attempts";
import {
  fixtureExecutionGeneration, fixtureOperatorRecoveryPermits, fixtureRecoveryPermits, fixtureSubjectPermits,
} from "./provider-fixture-authority";
import { createFixtureReceiptSigner } from "./provider-fixture-receipt";
import {
  checkManagedStartAuthority, createProviderSelectionResolver, executeManagedFixtureRead,
  runManagedStartGuard, type ManagedStartAuthority, type ProviderSelectionScope,
} from "./provider-registry";
import { PROVIDER_LIFECYCLE_FIXTURE, providerLifecycleFixtureFor, type ProviderLifecycleFixture } from "./provider-registry-rules";
import { runManagedProviderRecovery, type ManagedRecoveryResult } from "./provider-recovery";

/**
 * Composes the reviewed `neo-workspace.reminder_create` fixture: server-owned approval and enqueue with a typed
 * registry pin, a managed mark + start guard dispatch that commits exactly one synthetic attempt, the workspace
 * domain queue registration, and the original-attempt recovery path. Fixture-only and default-off; no live provider.
 */

const reminderContract = PROVIDER_LIFECYCLE_FIXTURE.operations.reminder_create.policy;

export type ManagedReminderDependencies = {
  environment: AppEnv;
  fixture?: ProviderLifecycleFixture;
  clock?: () => string;
  pause?: (point: ManagedPausePoint) => Promise<void>;
};

/** Deterministic pause points for the isolated acceptance harness. Unset outside tests. */
export type ManagedPausePoint = "before_read_guard" | "before_mark" | "after_mark" | "after_start" | "after_evidence";

type ReminderSelection = { targetId: string; revisionId: string; fence: number };

type BoundReminder = ReturnType<typeof bindProviderCapability<unknown, unknown>>;

function reminderPin(selection: ReminderSelection): RegistryPin {
  return { revisionId: selection.revisionId, operationKey: "reminder_create", revocationFence: selection.fence };
}

function composeReminderBinding(
  db: AppDatabase, deps: ManagedReminderDependencies, selection: ReminderSelection, generation: number,
): BoundReminder {
  const clock = deps.clock ?? (() => new Date().toISOString());
  return bindProviderCapability<unknown, unknown>(db, reminderContract, {
    contract: reminderContract,
    targetId: selection.targetId,
    adapterVersion: PROVIDER_LIFECYCLE_FIXTURE.adapterVersion,
    connectionGeneration: generation,
    providerState: "test",
    owner: "workspace",
    dispatchTimeoutMs: 30_000,
    registryPin: { revisionId: selection.revisionId, operationKey: "reminder_create" },
    async admit(transaction, intent, stage) {
      const pin = intent.registryPin;
      if (!pin || pin.operationKey !== "reminder_create") return false;
      const check = await checkManagedStartAuthority(transaction, deps.environment, {
        processEnabled: providerLifecycleFixtureFor(db, deps.environment, deps.fixture)?.enabled === true,
        authority: { targetId: intent.targetId, revisionId: pin.revisionId, operation: "reminder_create", fence: pin.revocationFence },
        now: clock, continuation: stage === "mark",
        lockAuthority: async (tx) => await fixtureExecutionGeneration(tx, {
          environment: deps.environment, workspaceId: intent.tenantId, actorUserId: intent.actorId, lock: true,
        }) === intent.connectionGeneration && await fixtureSubjectPermits(tx, intent.subjectId, true),
      });
      return check.permitted;
    },
    async invoke() {
      throw new CapabilityValidationError("unsupported");
    },
  }, async (database, intent) => {
    return await fixtureExecutionGeneration(database, {
      environment: deps.environment, workspaceId: intent.tenantId, actorUserId: intent.actorId,
    }) === intent.connectionGeneration ? "allowed" : "policy_denied";
  }, {
    clock: () => new Date(clock()),
    verifyReceipt: async (intent, reference, attempt) => {
      const pin = intent.registryPin;
      if (!pin || pin.operationKey !== "reminder_create") return undefined;
      const row = await readFixtureAttemptReceipt(db, {
        workspaceId: intent.tenantId, targetId: intent.targetId, revisionId: pin.revisionId,
        operationKey: "reminder_create", originalAttempt: attempt, revocationFence: pin.revocationFence,
      });
      if (!row || row.attemptId !== reference) return undefined;
      return {
        targetId: intent.targetId, reference, revision: intent.revision, observedAt: clock(),
        idempotencyKey: intent.idempotencyKey, connectionGeneration: intent.connectionGeneration, outcome: "succeeded",
      };
    },
  });
}

export type ManagedReminderRuntime = {
  /** Start the selection invalidation listener; the returned function closes it. Polling covers a lost listener. */
  start(): Promise<() => Promise<void>>;
  reviewReminder(scope: ManagedReminderScope, input: { title: string; dueAt: string }, display: { summary: string; expiresAt: string }): Promise<unknown>;
  confirmReminder(scope: ManagedReminderScope, input: { title: string; dueAt: string }, approval: { id: string; token: string; eventId: string }): Promise<unknown>;
  dispatchReminder(command: OutboxCommand): Promise<{ providerReference: string; response: unknown } | void>;
  readCalendar(scope: ManagedReminderScope & { calendarId: string }): ReturnType<typeof executeManagedFixtureRead>;
  /** Read-only lookup of the original fixture receipt under the operator's recovery authority. */
  recoverReminder(input: { commandId: string; workspaceId: string; actorUserId: string; note: string }): Promise<ManagedRecoveryResult>;
  /** Signed callback. Throws before any lookup when the signature, timestamp or body does not verify. */
  ingestReceipt(rawBody: Buffer, signature: string, timestamp: string): Promise<ManagedRecoveryResult>;
  workspaceQueue: DomainQueueRegistration;
};

export type ManagedReminderScope = {
  actorUserId: string;
  workspaceId: string;
  targetId: string;
  subjectId: string;
  sessionId: string;
  purpose: string;
  revision: string;
  idempotencyKey: string;
};

export function createManagedReminderRuntime(db: AppDatabase, deps: ManagedReminderDependencies): ManagedReminderRuntime {
  const clock = deps.clock ?? (() => new Date().toISOString());
  const authorizeGrant = async (database: AppDatabase, scope: ProviderSelectionScope) => await fixtureExecutionGeneration(database, {
    environment: deps.environment, workspaceId: scope.workspaceId, actorUserId: scope.actorUserId,
  }) !== undefined;
  const resolver = createProviderSelectionResolver(db, deps.environment, {
    fixture: deps.fixture, authorizeGrant, clock: () => new Date(clock()),
  });
  const bindings = new Map<string, BoundReminder>();
  const signer = createFixtureReceiptSigner(deps.fixture?.receiptPrivateKeyPem);
  const processEnabled = () => providerLifecycleFixtureFor(db, deps.environment, deps.fixture)?.enabled === true;

  function bindingFor(selection: ReminderSelection, generation: number): BoundReminder {
    const key = `${selection.targetId}:${selection.revisionId}:${generation}`;
    let binding = bindings.get(key);
    if (!binding) {
      binding = composeReminderBinding(db, deps, selection, generation);
      bindings.set(key, binding);
    }
    return binding;
  }

  async function selectReminder(scope: ManagedReminderScope) {
    const selection = await resolver.select({
      actorUserId: scope.actorUserId, workspaceId: scope.workspaceId, targetId: scope.targetId, operation: "reminder_create",
    });
    if (!selection) return undefined;
    const generation = await fixtureExecutionGeneration(db, {
      environment: deps.environment, workspaceId: scope.workspaceId, actorUserId: scope.actorUserId,
    });
    return generation === undefined ? undefined : { selection, binding: bindingFor(selection, generation) };
  }

  /** Rebuild the exact pinned binding a stored command was approved under. */
  function bindingForCommand(command: OutboxCommand<unknown, string>): BoundReminder {
    const reference = providerCapabilityCommandReference(command);
    if (reference.registryOperationKey !== "reminder_create" || !reference.registryRevisionId) {
      throw new CapabilityValidationError("unsupported");
    }
    return bindingFor({
      targetId: command.provider, revisionId: reference.registryRevisionId, fence: command.registryRevocationFence ?? 0,
    }, reference.connectionGeneration);
  }

  function reminderRequest(scope: ManagedReminderScope, input: { title: string; dueAt: string }, selection: ReminderSelection): CapabilityRequest {
    return {
      tenantId: scope.workspaceId, actorId: scope.actorUserId, subjectId: scope.subjectId, sessionId: scope.sessionId,
      purpose: scope.purpose, revision: scope.revision, idempotencyKey: scope.idempotencyKey, input,
      registryPin: reminderPin(selection),
    };
  }

  const proveApproval = async (transaction: AppDatabase, command: OutboxCommand) =>
    await bindingForCommand(command).provesStoredAttempt(transaction, command);

  const startAttempt = async (
    transaction: AppDatabase, attempt: { attemptId: string },
    intent: { tenantId: string; actorId: string; subjectId: string; targetId: string; registryPin?: RegistryPin },
    originalAttempt: string,
  ) => {
    const pin = intent.registryPin!;
    await insertFixtureAttemptStart(transaction, {
      attemptId: attempt.attemptId, workspaceId: intent.tenantId, actorUserId: intent.actorId,
      subjectUserId: intent.subjectId, targetId: intent.targetId, revisionId: pin.revisionId,
      operationKey: "reminder_create", revocationFence: pin.revocationFence, originalAttempt,
    });
  };

  const dispatchStart = async (
    intent: {
      tenantId: string; actorId: string; subjectId: string; targetId: string; connectionGeneration: number; registryPin?: RegistryPin;
    },
    deadline: string, originalAttempt: string,
    verifyClaim: (transaction: AppDatabase) => Promise<string | undefined>,
  ) => {
    await deps.pause?.("after_mark");
    const pin = intent.registryPin!;
    const authority: ManagedStartAuthority = {
      targetId: intent.targetId, revisionId: pin.revisionId, operation: "reminder_create", fence: pin.revocationFence,
    };
    const now = clock();
    const guard = await runManagedStartGuard(db, deps.environment, {
      processEnabled: processEnabled(), authority, now, deadline, clock,
      // Dispatch is always an already-approved command; the guard permits it only under an explicit suspension allowance.
      continuation: true,
      lockAuthority: async (transaction) => await fixtureExecutionGeneration(transaction, {
        environment: deps.environment, workspaceId: intent.tenantId, actorUserId: intent.actorId, lock: true,
      }) === intent.connectionGeneration && await fixtureSubjectPermits(transaction, intent.subjectId, true),
      verifyCommand: verifyClaim,
      start: (tx, attempt) => startAttempt(tx, attempt, intent, originalAttempt),
    });
    if (!guard.started) return undefined;
    await deps.pause?.("after_start");
    return { attemptId: guard.attemptId };
  };

  async function dispatch(command: OutboxCommand<unknown, string>) {
    await deps.pause?.("before_mark");
    return await bindingForCommand(command).dispatchManaged(command, dispatchStart);
  }

  const workspaceQueue = defineDomainQueueRegistration({
    schemaVersion: "neo-domain-queue-registration-v1",
    domain: "neo-workspace",
    eventContractVersion: "neo-fixture-workspace-events-v1",
    commandContractVersion: reminderContract.version,
    inbox: {},
    outbox: {
      [NEO_PROVIDER_CAPABILITY]: async (_database, command) => {
        return await dispatch(command);
      },
    },
  });

  return {
    start: () => resolver.start(),
    async reviewReminder(scope, input, display) {
      const selected = await selectReminder(scope);
      if (!selected) return { status: "refused", denial: "selection_unavailable" };
      return await selected.binding.review(reminderRequest(scope, input, selected.selection), display);
    },
    async confirmReminder(scope, input, approval) {
      const selected = await selectReminder(scope);
      if (!selected) return { status: "refused", denial: "selection_unavailable" };
      return await selected.binding.execute(reminderRequest(scope, input, selected.selection), { approval });
    },
    dispatchReminder: dispatch,
    readCalendar(scope) {
      return executeManagedFixtureRead({
        db, environment: deps.environment, fixture: deps.fixture, clock,
        beforeGuard: async () => await deps.pause?.("before_read_guard"),
        workspaceId: scope.workspaceId, actorUserId: scope.actorUserId, targetId: scope.targetId, calendarId: scope.calendarId,
        authorizeGrant, lockAuthority: async (transaction) => await fixtureExecutionGeneration(transaction, {
          environment: deps.environment, workspaceId: scope.workspaceId, actorUserId: scope.actorUserId, lock: true,
        }) !== undefined,
        startAttempt: async (transaction, attempt, pin) => {
          await insertFixtureAttemptStart(transaction, {
            attemptId: attempt.attemptId, workspaceId: scope.workspaceId, actorUserId: scope.actorUserId, targetId: pin.targetId,
            revisionId: pin.revisionId, operationKey: pin.operation, revocationFence: pin.fence,
            originalAttempt: `managed-read-${attempt.attemptId}`,
          });
        },
      });
    },
    async recoverReminder(input) {
      const operator = { environment: deps.environment, workspaceId: input.workspaceId, actorUserId: input.actorUserId };
      // Refuse before revealing whether the command exists.
      if (!await fixtureOperatorRecoveryPermits(db, operator)) {
        return { outcome: "unknown", commandId: input.commandId, reason: "authority_withdrawn" };
      }
      return await runManagedProviderRecovery({
        db, commandId: input.commandId, workspaceId: input.workspaceId, clock,
        resolveReceipt: async (command, pin, attempt) => {
          const row = await readFixtureAttemptReceipt(db, {
            workspaceId: command.tenantId, targetId: command.provider, revisionId: pin.revisionId,
            operationKey: pin.operation, originalAttempt: attempt, revocationFence: pin.fence,
          });
          if (!row) return undefined;
          return {
            reference: row.attemptId, observedAt: clock(),
            connectionGeneration: providerCapabilityCommandReference(command).connectionGeneration,
          };
        },
        proveApproval,
        lockRecoveryAuthority: async (transaction) => await fixtureOperatorRecoveryPermits(transaction, { ...operator, lock: true }),
        afterEvidence: async () => await deps.pause?.("after_evidence"),
        actor: { actorType: "admin", actorId: input.actorUserId }, note: input.note,
      });
    },
    async ingestReceipt(rawBody, signature, timestamp) {
      const receipt = signer.verify(rawBody, signature, timestamp, clock());
      const command = await db.queryOne<{ id: string }>(
        `SELECT id FROM outbox_commands WHERE tenant_id = $1 AND domain = 'neo-workspace' AND command_type = $2
           AND response_json::jsonb ->> 'attempt' = $3`,
        [receipt.workspaceId, NEO_PROVIDER_CAPABILITY, receipt.originalAttempt]);
      if (!command) return { outcome: "unknown", commandId: "", reason: "not_found" };
      return await runManagedProviderRecovery({
        db, commandId: command.id, workspaceId: receipt.workspaceId, clock,
        resolveReceipt: async (stored, pin, attempt) => {
          if (receipt.targetId !== stored.provider || receipt.revisionId !== pin.revisionId
              || receipt.operationKey !== pin.operation || receipt.revocationFence !== pin.fence
              || receipt.originalAttempt !== attempt
              || receipt.connectionGeneration !== providerCapabilityCommandReference(stored).connectionGeneration) return undefined;
          const row = await readFixtureAttemptReceipt(db, {
            workspaceId: stored.tenantId, targetId: stored.provider, revisionId: pin.revisionId,
            operationKey: pin.operation, originalAttempt: attempt, revocationFence: pin.fence,
          });
          // Only a committed start can settle. Another reference is a conflict only once that start is the saved one.
          if (!row || (row.attemptId !== receipt.attemptId && stored.providerReference !== row.attemptId)) return undefined;
          return { reference: receipt.attemptId, observedAt: receipt.observedAt, connectionGeneration: receipt.connectionGeneration };
        },
        proveApproval,
        // The callback carries no session: recovery authority is the approving actor's grant for this workspace.
        lockRecoveryAuthority: async (transaction, stored) => {
          // Workspace before approval, the order workspace deletion uses. The grant comes after the approval, as in
          // participant erasure.
          await transaction.queryOne("SELECT id FROM neo_workspaces WHERE id = $1 FOR SHARE", [stored.tenantId]);
          const approval = await transaction.queryOne<{ actor_id: string }>(
            "SELECT actor_id FROM platform_pending_confirmations WHERE id = $1 AND tenant_id = $2 AND domain = 'neo-workspace' FOR SHARE",
            [stored.actionId, stored.tenantId]);
          return Boolean(approval) && await fixtureRecoveryPermits(transaction, {
            environment: deps.environment, workspaceId: stored.tenantId, actorUserId: approval!.actor_id, lock: true,
          });
        },
        afterEvidence: async () => await deps.pause?.("after_evidence"),
        actor: { actorType: "system", actorId: "provider-lifecycle-fixture" }, note: "Verified fixture reminder receipt",
      });
    },
    workspaceQueue,
  };
}
