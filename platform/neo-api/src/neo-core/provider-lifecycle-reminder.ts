import type { AppDatabase } from "../shared/db";
import type { AppEnv } from "../shared/env";
import type { AuditActor } from "../shared/audit";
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
import { createFixtureReceiptSigner, type FixtureReceiptSigner } from "./provider-fixture-receipt";
import {
  createProviderSelectionResolver, executeManagedFixtureRead,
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
  authorizeGrant: (db: AppDatabase, scope: ProviderSelectionScope) => Promise<boolean>;
  lockAuthority: (transaction: AppDatabase, workspaceId: string) => Promise<boolean>;
};

type ReminderSelection = { targetId: string; revisionId: string; fence: number };

type BoundReminder = ReturnType<typeof bindProviderCapability<unknown, unknown>>;

function reminderPin(selection: ReminderSelection): RegistryPin {
  return { revisionId: selection.revisionId, operationKey: "reminder_create", revocationFence: selection.fence };
}

function composeReminderBinding(db: AppDatabase, deps: ManagedReminderDependencies, selection: ReminderSelection): BoundReminder {
  const clock = deps.clock ?? (() => new Date().toISOString());
  return bindProviderCapability<unknown, unknown>(db, reminderContract, {
    contract: reminderContract,
    targetId: selection.targetId,
    adapterVersion: PROVIDER_LIFECYCLE_FIXTURE.adapterVersion,
    connectionGeneration: 1,
    providerState: "test",
    owner: "workspace",
    dispatchTimeoutMs: 30_000,
    registryPin: { revisionId: selection.revisionId, operationKey: "reminder_create" },
    async invoke() {
      throw new CapabilityValidationError("unsupported");
    },
  }, async (database, intent) => {
    if (!await deps.authorizeGrant(database, {
      actorUserId: intent.actorId, workspaceId: intent.tenantId, targetId: intent.targetId, operation: "reminder_create",
    })) return "policy_denied";
    return "allowed";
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
  reviewReminder(scope: ManagedReminderScope, input: { title: string; dueAt: string }, display: { summary: string; expiresAt: string }): Promise<unknown>;
  confirmReminder(scope: ManagedReminderScope, input: { title: string; dueAt: string }, approval: { id: string; token: string; eventId: string }): Promise<unknown>;
  dispatchReminder(command: OutboxCommand): Promise<{ providerReference: string; response: unknown } | void>;
  readCalendar(scope: ManagedReminderScope & { calendarId: string }): ReturnType<typeof executeManagedFixtureRead>;
  recoverReminder(input: {
    commandId: string; actor: AuditActor; note: string;
    resolveReceipt?: Parameters<typeof runManagedProviderRecovery>[0]["resolveReceipt"];
  }): Promise<ManagedRecoveryResult>;
  verifyReceipt(rawBody: string | Buffer, signature: string, timestamp: string): ReturnType<FixtureReceiptSigner["verify"]>;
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
  const resolver = createProviderSelectionResolver(db, deps.environment, {
    fixture: deps.fixture, authorizeGrant: deps.authorizeGrant, clock: () => new Date(clock()),
  });
  const bindings = new Map<string, BoundReminder>();
  const signer = createFixtureReceiptSigner();
  const processEnabled = () => providerLifecycleFixtureFor(db, deps.environment, deps.fixture)?.enabled === true;

  function bindingFor(selection: ReminderSelection): BoundReminder {
    const key = `${selection.targetId}:${selection.revisionId}`;
    let binding = bindings.get(key);
    if (!binding) {
      binding = composeReminderBinding(db, deps, selection);
      bindings.set(key, binding);
    }
    return binding;
  }

  async function selectReminder(scope: ManagedReminderScope): Promise<ReminderSelection | undefined> {
    return await resolver.select({
      actorUserId: scope.actorUserId, workspaceId: scope.workspaceId, targetId: scope.targetId, operation: "reminder_create",
    });
  }

  function reminderRequest(scope: ManagedReminderScope, input: { title: string; dueAt: string }, selection: ReminderSelection): CapabilityRequest {
    return {
      tenantId: scope.workspaceId, actorId: scope.actorUserId, subjectId: scope.subjectId, sessionId: scope.sessionId,
      purpose: scope.purpose, revision: scope.revision, idempotencyKey: scope.idempotencyKey, input,
      registryPin: reminderPin(selection),
    };
  }

  const startAttempt = async (
    transaction: AppDatabase, attempt: { attemptId: string }, intent: { tenantId: string; targetId: string; registryPin?: RegistryPin }, originalAttempt: string,
  ) => {
    const pin = intent.registryPin!;
    await insertFixtureAttemptStart(transaction, {
      attemptId: attempt.attemptId, workspaceId: intent.tenantId, targetId: intent.targetId, revisionId: pin.revisionId,
      operationKey: "reminder_create", revocationFence: pin.revocationFence, originalAttempt,
    });
  };

  const dispatchStart = async (
    intent: { tenantId: string; targetId: string; registryPin?: RegistryPin }, deadline: string, originalAttempt: string,
  ) => {
    const pin = intent.registryPin!;
    const authority: ManagedStartAuthority = {
      targetId: intent.targetId, revisionId: pin.revisionId, operation: "reminder_create", fence: pin.revocationFence,
    };
    const now = clock();
    const guard = await runManagedStartGuard(db, deps.environment, {
      processEnabled: processEnabled(), authority, now, deadline, clock,
      lockAuthority: (transaction) => deps.lockAuthority(transaction, intent.tenantId),
      start: (tx, attempt) => startAttempt(tx, attempt, intent, originalAttempt),
    });
    return guard.started ? { attemptId: guard.attemptId } : undefined;
  };

  const workspaceQueue = defineDomainQueueRegistration({
    schemaVersion: "neo-domain-queue-registration-v1",
    domain: "neo-workspace",
    eventContractVersion: "neo-fixture-workspace-events-v1",
    commandContractVersion: reminderContract.version,
    inbox: {},
    outbox: {
      [NEO_PROVIDER_CAPABILITY]: async (_database, command) => {
        const reference = providerCapabilityCommandReference(command);
        if (reference.registryOperationKey !== "reminder_create" || !reference.registryRevisionId) {
          throw new CapabilityValidationError("unsupported");
        }
        const binding = bindingFor({ targetId: command.provider, revisionId: reference.registryRevisionId, fence: command.registryRevocationFence ?? 0 });
        return await binding.dispatchManaged(command, dispatchStart);
      },
    },
  });

  return {
    async reviewReminder(scope, input, display) {
      const selection = await selectReminder(scope);
      if (!selection) return { status: "refused", denial: "selection_unavailable" };
      return await bindingFor(selection).review(reminderRequest(scope, input, selection), display);
    },
    async confirmReminder(scope, input, approval) {
      const selection = await selectReminder(scope);
      if (!selection) return { status: "refused", denial: "selection_unavailable" };
      return await bindingFor(selection).execute(reminderRequest(scope, input, selection), { approval });
    },
    async dispatchReminder(command) {
      const reference = providerCapabilityCommandReference(command);
      if (reference.registryOperationKey !== "reminder_create" || !reference.registryRevisionId) {
        throw new CapabilityValidationError("unsupported");
      }
      const binding = bindingFor({ targetId: command.provider, revisionId: reference.registryRevisionId, fence: command.registryRevocationFence ?? 0 });
      return await binding.dispatchManaged(command, dispatchStart);
    },
    readCalendar(scope) {
      return executeManagedFixtureRead({
        db, environment: deps.environment, fixture: deps.fixture, clock,
        workspaceId: scope.workspaceId, actorUserId: scope.actorUserId, targetId: scope.targetId, calendarId: scope.calendarId,
        authorizeGrant: deps.authorizeGrant, lockAuthority: (transaction) => deps.lockAuthority(transaction, scope.workspaceId),
        startAttempt: async (transaction, attempt, pin) => {
          await insertFixtureAttemptStart(transaction, {
            attemptId: attempt.attemptId, workspaceId: scope.workspaceId, targetId: pin.targetId,
            revisionId: pin.revisionId, operationKey: pin.operation, revocationFence: pin.fence,
            originalAttempt: `managed-read-${attempt.attemptId}`,
          });
        },
      });
    },
    recoverReminder(input) {
      return runManagedProviderRecovery({
        db, commandId: input.commandId, clock,
        resolveReceipt: input.resolveReceipt ?? (async (command, pin, attempt) => {
          const row = await readFixtureAttemptReceipt(db, {
            workspaceId: command.tenantId, targetId: command.provider, revisionId: pin.revisionId,
            operationKey: pin.operation, originalAttempt: attempt, revocationFence: pin.fence,
          });
          if (!row) return undefined;
          return { reference: row.attemptId, observedAt: clock(), connectionGeneration: 1 };
        }),
        lockRecoveryAuthority: (transaction, command) => deps.lockAuthority(transaction, command.tenantId), actor: input.actor, note: input.note,
      });
    },
    verifyReceipt: (rawBody, signature, timestamp) => signer.verify(rawBody, signature, timestamp),
    workspaceQueue,
  };
}
