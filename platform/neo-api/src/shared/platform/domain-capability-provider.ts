import { AsyncLocalStorage } from "node:async_hooks";
import { isDeepStrictEqual } from "node:util";
import type { AppDatabase } from "../db";
import {
  AmbiguousProviderError, assertOutsideDurableDispatchPreparation, createDurableOutboxEvidenceVerifier,
  DurableOutboxPreDispatchError, durableOutboxDispatchMarker, enqueueOutboxCommand, getOutboxCommand, isRetryableDurablePreDispatchDatabaseError,
  markDurableOutboxDispatchStarted, NEO_PROVIDER_CAPABILITY,
  recordDurableOutboxDispatchReference, type DurableOutboxEvidence, type OutboxCommand,
} from "../durable-queue";
import { withCanonicalParticipantLock } from "../identity";
import {
  claimDomainConfirmation, completeDomainConfirmation, createDomainConfirmation,
  defineDomainConfirmationRegistration, domainConfirmationToken, getDomainConfirmation,
  PlatformDomainConfirmationError, verifyDomainConfirmationDigests,
} from "./domain-confirmation";
import {
  assertFreshCapabilityQuote, capabilityInstant, capabilityJson, capabilityReference,
  CapabilityValidationError, decodeCapabilityEvidence, decodeCapabilityQuote, defineProviderCapability,
  isCapabilityAction, type CapabilityBindingKey, type CapabilityEvidence, type CapabilityFailure, type CapabilityFailureCode,
  type CapabilityQuote, type CapabilityReference, type ProviderCapabilityContract,
} from "./domain-capability-contract";
import type { ProviderState } from "./domain-provider";
import { defineDomainPolicyRegistration, evaluateDomainPolicy } from "./domain-policy";
import { isVersionedContractId, type VersionedContractId } from "./domain-tools";
import { HomesCapabilityDispatchGateTimeout, withHomesCapabilityDispatchGate } from "./homes-capability-dispatch";

export type CapabilityScope = {
  tenantId: string;
  actorId: string;
  subjectId: string;
  sessionId: string;
  purpose: string;
  revision: string;
  idempotencyKey: string;
  registryPin?: RegistryPin;
};

/** Full typed registry pin bound to a managed approval and its outbox command. */
export type RegistryPin = {
  revisionId: string;
  operationKey: string;
  revocationFence: number;
};

export type CapabilityRequest = CapabilityScope & { input: unknown; quote?: CapabilityQuote };
type CapabilityIntent<T> = CapabilityScope & {
  contract: CapabilityReference;
  targetId: string;
  adapterVersion: VersionedContractId;
  connectionGeneration: number;
  providerState: Exclude<ProviderState, "disabled">;
  permissions: readonly string[];
  policyVersion: VersionedContractId;
  input: T;
  quote: CapabilityQuote | null;
  approvalExpiresAt: string | null;
  privacyOwner: "homes" | "workspace";
  dispatchTimeoutMs: number;
};

type Receipt = CapabilityEvidence & { idempotencyKey: string; connectionGeneration: number };

export type ProviderCapabilityReply =
  | { status: "read"; output: unknown }
  | { status: "not_dispatched"; code: CapabilityFailureCode }
  | { status: "dispatched"; reference: string }
  | { status: "uncertain"; reference?: string }
  | { status: "confirmed"; output: unknown; receipt: Receipt };

export type ProviderCapabilityBinding<TInput> = Readonly<{
  contract: CapabilityReference;
  targetId: string;
  adapterVersion: VersionedContractId;
  connectionGeneration: number;
  providerState: ProviderState;
  owner: "homes" | "workspace" | "commerce" | "personal";
  dispatchTimeoutMs: number;
  /** Static binding-lookup pin (revision + operation). The fence is bound per approval and command. */
  registryPin?: { revisionId: string; operationKey: string };
  /**
   * Lock and re-read current registry authority for a managed intent, inside the caller's transaction and before
   * the confirmation or outbox lock. `mark` is an already approved command; the others admit new work.
   */
  admit?(transaction: AppDatabase, intent: Readonly<CapabilityIntent<TInput>>, stage: "review" | "confirm" | "mark"): Promise<boolean>;
  invoke(intent: Readonly<CapabilityIntent<TInput>>, control: ProviderCallControl): Promise<ProviderCapabilityReply>;
}>;

export type CapabilityResult<T> =
  | CapabilityFailure
  | { status: "read"; output: T }
  | { status: "confirmed"; dispatch: "sent"; output: T; receipt: Receipt }
  | {
    status: "uncertain_outcome"; dispatch: "sent" | "unknown";
    targetId: string; idempotencyKey: string; reference?: string;
  };

type ProviderCallResult<T> = Exclude<CapabilityResult<T>, { status: "confirmed" }>
  | (Extract<CapabilityResult<T>, { status: "confirmed" }> & { evidence: DurableOutboxEvidence });

export type CapabilityAuthority<TInput> = (
  db: AppDatabase, intent: Readonly<CapabilityIntent<TInput>>,
) => Promise<"allowed" | "policy_denied" | "not_eligible" | "stale" | "rate_limited" | "retryable_pre_dispatch">;

type ProviderCallControl = { kind: "read" } | { kind: "dispatch"; deadline: string; signal: AbortSignal };
type Approval = { id: string; token: string; eventId: string };
type Queued = { status: "queued"; commandId: string };
type ReceiptOutcome = "succeeded" | "failed";
type AbsentReceipt = Omit<Receipt, "reference"> & { final: true };
const supportedOwners = new Map<string, "homes" | "workspace">([["homes", "homes"], ["neo-workspace", "workspace"]]);
export class UnsupportedCapabilityOwnerError extends CapabilityValidationError {
  constructor(readonly owner: ProviderCapabilityBinding<unknown>["owner"]) {
    super("unsupported");
    this.name = "UnsupportedCapabilityOwnerError";
  }
}
type CapabilityCommand = OutboxCommand<unknown, string>;
type VerifyReceipt<T> = (
  intent: Readonly<CapabilityIntent<T>>, reference: string, attempt: string,
) => Promise<(Receipt & { outcome: ReceiptOutcome }) | undefined>;

export function providerCapabilityCommandReference(command: CapabilityCommand): CapabilityBindingKey {
  const payload = command.payload;
  if (command.commandType !== NEO_PROVIDER_CAPABILITY || !isVersionedContractId(command.commandContractVersion)
      || !payload || typeof payload !== "object" || !("capabilityId" in payload)
      || typeof payload.capabilityId !== "string" || !/^[a-z][a-z0-9-]*\.[a-z][a-z0-9_]*$/.test(payload.capabilityId)
      || !("adapterVersion" in payload) || typeof payload.adapterVersion !== "string" || !isVersionedContractId(payload.adapterVersion)
      || !("connectionGeneration" in payload) || typeof payload.connectionGeneration !== "number"
      || !Number.isSafeInteger(payload.connectionGeneration) || payload.connectionGeneration < 1) {
    throw new CapabilityValidationError("unsupported");
  }
  const registryRevisionId = command.registryRevisionId;
  const registryOperationKey = command.registryOperationKey;
  if ((registryRevisionId === undefined) !== (registryOperationKey === undefined)) {
    throw new CapabilityValidationError("unsupported");
  }
  return {
    id: payload.capabilityId as CapabilityReference["id"], version: command.commandContractVersion,
    targetId: command.provider, adapterVersion: payload.adapterVersion, connectionGeneration: payload.connectionGeneration,
    ...(registryRevisionId !== undefined && registryOperationKey !== undefined
      ? { registryRevisionId, registryOperationKey } : {}),
  };
}

function failed(code: CapabilityFailureCode): CapabilityFailure {
  return { status: "failed", code };
}

function knownFailure(code: CapabilityFailureCode): boolean {
  return ["unsupported", "invalid", "not_eligible", "stale", "partial", "rate_limited", "policy_denied", "retryable_pre_dispatch"].includes(code);
}

function failedValidation(error: unknown): CapabilityFailure {
  return failed(error instanceof CapabilityValidationError ? error.code : "invalid");
}

function matchesQuote(quote: CapabilityQuote, intent: CapabilityIntent<unknown>): boolean {
  return quote.evidence.targetId === intent.targetId && quote.evidence.revision === intent.revision;
}

/** Compose reviewed policy and an adapter at a server-owned entry point. */
export function bindProviderCapability<TInput, TOutput>(
  db: AppDatabase,
  definition: ProviderCapabilityContract<TInput, TOutput>,
  adapter: ProviderCapabilityBinding<NoInfer<TInput>>,
  authorize: CapabilityAuthority<NoInfer<TInput>>,
  options: {
    clock?: () => Date; verifyReceipt?: VerifyReceipt<NoInfer<TInput>>;
    nonReceipt?: {
      maximumArrivalDelayMs: number;
      lookup: (intent: Readonly<CapabilityIntent<NoInfer<TInput>>>, deadline: string) => Promise<AbsentReceipt | undefined>;
    };
  } = {},
) {
  const contract = defineProviderCapability(definition);
  const reference = Object.freeze({ id: contract.id, version: contract.version });
  const { targetId, adapterVersion, connectionGeneration, providerState, invoke, owner, dispatchTimeoutMs, registryPin, admit } = adapter;
  const [domain, tool] = contract.id.split(".");
  const registeredOwner = supportedOwners.get(contract.ownerDomain);
  if (!registeredOwner || contract.ownerDomain !== domain || registeredOwner !== owner) {
    throw new UnsupportedCapabilityOwnerError(owner);
  }
  if (registryPin !== undefined) {
    capabilityReference(registryPin.revisionId);
    capabilityReference(registryPin.operationKey);
  }
  const bindingKey = Object.freeze({ ...reference, targetId, adapterVersion, connectionGeneration,
    ...(registryPin ? { registryRevisionId: registryPin.revisionId, registryOperationKey: registryPin.operationKey } : {}) });
  capabilityReference(targetId);
  if (adapter.contract.id !== reference.id || adapter.contract.version !== reference.version
      || !isVersionedContractId(adapterVersion) || !Number.isSafeInteger(connectionGeneration) || connectionGeneration < 1
      || !Number.isSafeInteger(dispatchTimeoutMs) || dispatchTimeoutMs <= 0 || dispatchTimeoutMs > 300_000
      || !["live", "sandbox", "test", "disabled"].includes(providerState)) {
    throw new CapabilityValidationError("unsupported");
  }
  const action = isCapabilityAction(contract.effect);
  const policy = defineDomainPolicyRegistration({
    schemaVersion: "neo-domain-policy-registration-v1",
    domain, policyVersion: contract.policyVersion,
    policies: { authorize: (input: { db: AppDatabase; intent: CapabilityIntent<TInput> }) => authorize(input.db, input.intent) },
  });
  const confirmation = defineDomainConfirmationRegistration({
    schemaVersion: "neo-domain-confirmation-registration-v1",
    domain, actionContractVersion: contract.version,
    codecs: { [tool]: {
      payloadSchemaVersion: "neo-provider-capability-intent-v3",
      validate: (payload: CapabilityIntent<TInput>) => {
        const { quote, ...scope } = payload;
        if (!isDeepStrictEqual(payload, makeIntent({ ...scope, ...(quote === null ? {} : { quote }) }, payload.approvalExpiresAt))) {
          throw new CapabilityValidationError();
        }
      },
    } },
  });
  const clock = options.clock ?? (() => new Date());
  const verify = options.verifyReceipt;
  const nonReceipt = options.nonReceipt && { ...options.nonReceipt };
  if (nonReceipt && (!Number.isSafeInteger(nonReceipt.maximumArrivalDelayMs) || nonReceipt.maximumArrivalDelayMs < 0)) {
    throw new CapabilityValidationError();
  }
  const now = () => clock().toISOString();

  function makeIntent(request: CapabilityRequest, approvalExpiresAt: string | null = null): CapabilityIntent<TInput> {
    if (providerState === "disabled") throw new CapabilityValidationError("unsupported");
    if (Object.hasOwn(request, "quote") && request.quote === undefined) throw new CapabilityValidationError();
    const pin = request.registryPin;
    if (registryPin !== undefined) {
      if (!pin || pin.revisionId !== registryPin.revisionId || pin.operationKey !== registryPin.operationKey) {
        throw new CapabilityValidationError("unsupported");
      }
    } else if (pin !== undefined) {
      throw new CapabilityValidationError("unsupported");
    }
    if (pin !== undefined) {
      capabilityReference(pin.revisionId);
      capabilityReference(pin.operationKey);
      if (!Number.isSafeInteger(pin.revocationFence) || pin.revocationFence < 0) throw new CapabilityValidationError();
    }
    const intent: CapabilityIntent<TInput> = {
      tenantId: capabilityReference(request.tenantId), actorId: capabilityReference(request.actorId),
      subjectId: capabilityReference(request.subjectId), sessionId: capabilityReference(request.sessionId),
      purpose: capabilityReference(request.purpose), revision: capabilityReference(request.revision),
      idempotencyKey: capabilityReference(request.idempotencyKey), contract: reference, targetId,
      adapterVersion, connectionGeneration, providerState, permissions: contract.permissions, policyVersion: policy.policyVersion,
      input: capabilityJson(contract.input(capabilityJson(request.input))),
      quote: request.quote === undefined ? null : decodeCapabilityQuote(capabilityJson(request.quote)),
      approvalExpiresAt: approvalExpiresAt === null ? null : capabilityInstant(approvalExpiresAt),
      privacyOwner: owner === "homes" ? "homes" : "workspace", dispatchTimeoutMs,
      ...(pin ? { registryPin: { revisionId: pin.revisionId, operationKey: pin.operationKey, revocationFence: pin.revocationFence } } : {}),
    };
    if ((contract.effect === "financial" && intent.quote?.total.status !== "known")
        || (intent.quote && !matchesQuote(intent.quote, intent))) throw new CapabilityValidationError();
    return intent;
  }

  function checkQuote(intent: CapabilityIntent<TInput>, time: string): void {
    if (intent.quote) assertFreshCapabilityQuote(intent.quote, time);
  }

  async function readHomesParticipants(tx: AppDatabase, scope: CapabilityScope) {
    if (owner !== "homes") return [];
    const actorKey = scope.actorId.startsWith("participant:") ? scope.actorId.slice("participant:".length) : scope.actorId;
    const participants = await tx.query<{ id: string; canonical_phone: string; erased_at: string | null }>(
      `SELECT id, canonical_phone, erased_at FROM homes_participants WHERE tenant_id = $1
         AND (id IN ($2, $3) OR user_id = $3 OR canonical_phone IN ($3, '+' || $3))
       ORDER BY id`, [scope.tenantId, scope.subjectId, actorKey],
    );
    if (!participants.some(({ id }) => id === scope.subjectId)
        || scope.actorId.startsWith("participant:") && !participants.some(({ id }) => id === actorKey)) {
      throw new DurableOutboxPreDispatchError("policy_denied");
    }
    return participants;
  }

  async function lockHomesParticipants(tx: AppDatabase, scope: CapabilityScope): Promise<string[]> {
    const participants = await readHomesParticipants(tx, scope);
    // Introduction delivery also locks participant rows in ID order.
    for (const participant of participants) {
      if (participant.erased_at || participant.canonical_phone.startsWith("deleted:")) throw new DurableOutboxPreDispatchError("policy_denied");
      await withCanonicalParticipantLock(tx, participant.canonical_phone, async (locked) => {
        const active = await locked.queryOne(
          `SELECT id FROM homes_participants WHERE tenant_id = $1 AND id = $2 AND erased_at IS NULL
             AND canonical_phone = $3 FOR UPDATE`, [scope.tenantId, participant.id, participant.canonical_phone],
        );
        if (!active) throw new DurableOutboxPreDispatchError("policy_denied");
      });
    }
    return participants.map(({ id }) => id);
  }

  function checkPolicy(database: AppDatabase, intent: CapabilityIntent<TInput>) {
    return evaluateDomainPolicy(policy, domain, "authorize", { db: database, intent: structuredClone(intent) });
  }

  function matchesAttempt(receipt: Omit<Receipt, "reference">, intent: CapabilityIntent<TInput>): boolean {
    return receipt.targetId === targetId
      && receipt.connectionGeneration === connectionGeneration && receipt.revision === intent.revision
      && receipt.idempotencyKey === intent.idempotencyKey && capabilityInstant(receipt.observedAt) <= now();
  }

  function uncertain(
    intent: CapabilityIntent<TInput>, dispatch: "sent" | "unknown", reference?: string,
  ): Extract<CapabilityResult<TOutput>, { status: "uncertain_outcome" }> {
    return {
      status: "uncertain_outcome", dispatch, targetId, idempotencyKey: intent.idempotencyKey,
      ...(reference === undefined ? {} : { reference }),
    };
  }

  async function callProvider(
    intent: CapabilityIntent<TInput>, control: ProviderCallControl = { kind: "read" },
    confirmDispatch?: (reference: string) => Promise<DurableOutboxEvidence>,
  ): Promise<ProviderCallResult<TOutput>> {
    let reply: ProviderCapabilityReply;
    try {
      assertOutsideDurableDispatchPreparation();
      reply = await invoke(structuredClone(intent), control);
    } catch {
      return action ? uncertain(intent, "unknown") : failed("partial");
    }
    try {
      if (reply.status === "not_dispatched" && knownFailure(reply.code)) return failed(reply.code);
      if (!action) {
        if (reply.status !== "read") return failed("invalid");
        return { status: "read", output: capabilityJson(contract.output(reply.output)) };
      }
      if (reply.status === "dispatched") return uncertain(intent, "sent", capabilityReference(reply.reference));
      if (reply.status === "uncertain") {
        return uncertain(intent, "unknown", reply.reference === undefined ? undefined : capabilityReference(reply.reference));
      }
      if (reply.status === "confirmed") {
        const evidence = decodeCapabilityEvidence(reply.receipt);
        const receipt = {
          ...evidence, idempotencyKey: capabilityReference(reply.receipt.idempotencyKey),
          connectionGeneration: reply.receipt.connectionGeneration,
        };
        if (matchesAttempt(receipt, intent)) {
          try {
            const verified = await confirmDispatch?.(receipt.reference);
            if (verified) {
              return { status: "confirmed", dispatch: "sent", receipt, output: capabilityJson(contract.output(reply.output)), evidence: verified };
            }
          } catch {
            return uncertain(intent, "sent", receipt.reference);
          }
          return uncertain(intent, "sent", receipt.reference);
        }
      }
    } catch {
      return action ? uncertain(intent, "unknown") : failed("invalid");
    }
    return uncertain(intent, "unknown");
  }

  async function review(request: CapabilityRequest, display: { summary: string; expiresAt: string }) {
    if (!action) return failed("unsupported");
    const { summary, expiresAt } = display;
    let intent: CapabilityIntent<TInput>;
    let time: string;
    try {
      intent = makeIntent(request);
      time = now();
      capabilityInstant(expiresAt);
      if (expiresAt <= time) return failed("stale");
      checkQuote(intent, time);
    } catch (error) {
      return failedValidation(error);
    }
    try {
      return await db.transaction(async (tx) => {
        if (admit && !await admit(tx, structuredClone(intent), "review")) return failed("policy_denied");
        await lockHomesParticipants(tx, intent);
        const decision = await checkPolicy(tx, intent);
        if (decision !== "allowed") return failed(decision);
        const approvalExpiresAt = intent.quote ? [
          expiresAt, intent.quote.expiresAt,
          new Date(Math.min(Date.parse(intent.quote.evidence.observedAt) + intent.quote.freshnessMs,
            Date.parse(expiresAt))).toISOString(),
        ].sort()[0] : expiresAt;
        const { confirmation: saved, token } = await createDomainConfirmation(tx, confirmation, {
          ...intent, actionType: tool, payload: { ...intent, approvalExpiresAt }, displayedSummary: summary,
          subjectType: owner === "homes" ? "homes_provider_capability" : undefined,
          expiresAt: approvalExpiresAt, now: time,
        });
        return { status: "review" as const, id: saved.id, token };
      });
    } catch (error) {
      if (error instanceof DurableOutboxPreDispatchError) return failed("policy_denied");
      throw error;
    }
  }

  async function execute(
    request: CapabilityRequest, options: { replay?: boolean; approval?: Approval } = {},
  ): Promise<CapabilityResult<TOutput> | Queued> {
    if (options.replay) return failed("policy_denied");
    let intent: CapabilityIntent<TInput>;
    try {
      intent = makeIntent(request);
    } catch (error) {
      return failedValidation(error);
    }
    const approval = options.approval && { ...options.approval };
    if (!action) {
      const decision = await checkPolicy(db, intent);
      if (decision !== "allowed") return failed(decision);
      try {
        checkQuote(intent, now());
      } catch (error) {
        return failedValidation(error);
      }
      return callProvider(intent);
    }
    if (!approval?.eventId.trim()) return failed("policy_denied");

    try {
      return await db.transaction(async (tx) => {
        // Authority locks come first; a completed replay below creates no work and so does not depend on them.
        const admitted = !admit || await admit(tx, structuredClone(intent), "confirm");
        await lockHomesParticipants(tx, intent);
        // Serialize repeat events for this approval before loading the approved terms.
        await tx.queryOne(
          "SELECT id FROM platform_pending_confirmations WHERE id = $1 AND tenant_id = $2 AND domain = $3 FOR UPDATE",
          [approval.id, intent.tenantId, domain],
        );
        const saved = await getDomainConfirmation(tx, confirmation, { tenantId: intent.tenantId, id: approval.id });
        if (!verifyDomainConfirmationDigests(saved)
            || !isDeepStrictEqual(saved.payload, { ...intent, approvalExpiresAt: saved.expiresAt }) || saved.idempotencyKey !== intent.idempotencyKey
            || saved.actorId !== intent.actorId || saved.subjectId !== intent.subjectId || saved.sessionId !== intent.sessionId
            || approval.token !== domainConfirmationToken(saved)) return failed("policy_denied");
        if (saved.status === "completed" && saved.confirmationEventId === approval.eventId) {
          return admit && now() >= saved.expiresAt ? failed("stale") : saved.result as Queued;
        }
        if (!admitted) return failed("policy_denied");

        const decision = await checkPolicy(tx, intent);
        if (decision !== "allowed") return failed(decision);
        const time = now();
        checkQuote(intent, time);
        const claimed = await claimDomainConfirmation(tx, confirmation, {
          ...intent, token: approval.token, confirmationEventId: approval.eventId, now: time,
        });
        const { command, duplicate } = await enqueueOutboxCommand(tx, {
          commandType: NEO_PROVIDER_CAPABILITY, commandContractVersion: contract.version, domain,
          tenantId: intent.tenantId, provider: targetId, aggregateType: NEO_PROVIDER_CAPABILITY,
          aggregateId: intent.subjectId, actionId: claimed.id, idempotencyKey: scopedKey(intent),
          payload: { capabilityId: contract.id, adapterVersion, connectionGeneration }, orderingSequence: 0, now: time,
          ...(intent.registryPin ? {
            registryRevisionId: intent.registryPin.revisionId, registryOperationKey: intent.registryPin.operationKey,
            registryRevocationFence: intent.registryPin.revocationFence,
          } : {}),
        });
        // A collision within the approved scope rolls back the approval claim.
        if (duplicate) throw new CapabilityValidationError();
        const result = { status: "queued", commandId: command.id } as const;
        await completeDomainConfirmation(tx, confirmation, { tenantId: intent.tenantId, id: claimed.id, result, now: time });
        return result;
      });
    } catch (error) {
      if (error instanceof DurableOutboxPreDispatchError) return failed("policy_denied");
      if (error instanceof PlatformDomainConfirmationError) return failed(error.code === "expired" ? "stale" : "policy_denied");
      if (error instanceof CapabilityValidationError) return failed(error.code === "stale" ? "stale" : "policy_denied");
      throw error;
    }
  }

  function scopedKey(intent: CapabilityIntent<TInput>) {
    return JSON.stringify([intent.tenantId, domain, intent.idempotencyKey]);
  }

  async function loadAttempt(tx: AppDatabase, command: CapabilityCommand) {
    if (!action || command.domain !== domain || !command.actionId
        || !isDeepStrictEqual(providerCapabilityCommandReference(command), bindingKey)) {
      throw new CapabilityValidationError("unsupported");
    }
    const saved = await getDomainConfirmation(tx, confirmation, { tenantId: command.tenantId, id: command.actionId });
    const intent = saved.payload;
    if (saved.status !== "completed" || !verifyDomainConfirmationDigests(saved)
        || !isDeepStrictEqual(saved.result, { status: "queued", commandId: command.id })
        || intent.subjectId !== command.aggregateId || scopedKey(intent) !== command.idempotencyKey
        || saved.idempotencyKey !== intent.idempotencyKey || saved.tenantId !== intent.tenantId
        || saved.expiresAt !== intent.approvalExpiresAt
        || saved.actorId !== intent.actorId || saved.sessionId !== intent.sessionId || saved.subjectId !== intent.subjectId) {
      throw new CapabilityValidationError();
    }
    return saved;
  }

  /** Whether the stored approval still proves this pinned command, for original-attempt recovery. */
  async function provesStoredAttempt(tx: AppDatabase, command: CapabilityCommand): Promise<boolean> {
    try {
      const { payload: intent } = await loadAttempt(tx, command);
      return intent.targetId === command.provider && intent.registryPin?.revisionId === command.registryRevisionId
        && intent.registryPin?.revocationFence === command.registryRevocationFence
        && intent.connectionGeneration === providerCapabilityCommandReference(command).connectionGeneration;
    } catch (error) {
      if (error instanceof CapabilityValidationError || error instanceof PlatformDomainConfirmationError) return false;
      throw error;
    }
  }

  async function dispatch(command: CapabilityCommand) {
    const startedAt = now();
    const dispatchStarted = performance.now();
    const deadline = new Date(Date.parse(startedAt) + dispatchTimeoutMs).toISOString();
    const startTransport = AsyncLocalStorage.bind(async (approved: CapabilityIntent<TInput>, leaseExpiresAt: string) => {
      const time = now();
      const remaining = Math.min(Date.parse(deadline) - Date.parse(time), dispatchTimeoutMs - (performance.now() - dispatchStarted));
      if (remaining <= 0 || time >= leaseExpiresAt || time >= approved.approvalExpiresAt!) {
        return capabilityOutboxResult(uncertain(approved, "unknown"));
      }
      let attemptedReference: string | undefined;
      const remember = async (reference: string) => {
        attemptedReference = reference;
        const recorded = await recordDurableOutboxDispatchReference(db, command, reference);
        if (recorded === "refused" || recorded === "conflict") throw new AmbiguousProviderError("Provider reference requires review.");
      };
      const controller = new AbortController();
      let timeout: ReturnType<typeof setTimeout> | undefined;
      const deadlineReached = new Promise<ProviderCallResult<TOutput>>((resolve) => {
        timeout = setTimeout(() => {
          resolve(uncertain(approved, "unknown"));
          controller.abort();
        }, remaining);
      });
      const confirmDispatch = async (reference: string) => {
        await remember(reference);
        const evidence = await verifyEvidence(db, command.id, "succeeded", now, reference, command.leaseOwner);
        if (!("verified" in evidence)) throw new AmbiguousProviderError("Provider outcome requires verification.");
        return evidence;
      };
      const delivery = callProvider(approved, { kind: "dispatch", deadline, signal: controller.signal }, confirmDispatch).then(async (result) => {
        if (result.status === "uncertain_outcome" && result.reference && result.reference !== attemptedReference) {
          await remember(result.reference);
        }
        return result;
      });
      try {
        return capabilityOutboxResult(await Promise.race([delivery, deadlineReached]));
      } finally {
        clearTimeout(timeout);
      }
    });

    const prepareAndDispatch = async (homesParticipants?: string[]) => {
      let intent: CapabilityIntent<TInput> | undefined;
      let leaseExpiresAt: string | undefined;
      const marked = await markDurableOutboxDispatchStarted(db, command, now(), deadline, {
        clock: now,
        lockScope: async (tx) => {
          if (owner === "homes") {
            const saved = await loadAttempt(tx, await getOutboxCommand(tx, command.id));
            const locked = await lockHomesParticipants(tx, saved.payload);
            if (!isDeepStrictEqual(locked, homesParticipants)) throw new CapabilityValidationError("stale");
          }
        },
        prepare: async (tx, current) => {
          const saved = await loadAttempt(tx, current);
          const decision = await checkPolicy(tx, saved.payload);
          if (decision !== "allowed") {
            throw new DurableOutboxPreDispatchError(decision, decision === "rate_limited" || decision === "retryable_pre_dispatch");
          }
          const time = now();
          if (time >= saved.expiresAt || !current.leaseExpiresAt || time >= current.leaseExpiresAt || time >= deadline) {
            throw new CapabilityValidationError("stale");
          }
          checkQuote(saved.payload, time);
          intent = saved.payload;
          leaseExpiresAt = current.leaseExpiresAt;
        },
      });
      if (!marked || !intent || !leaseExpiresAt) throw new CapabilityValidationError("stale");
      return startTransport(intent, leaseExpiresAt);
    };

    try {
      if (owner !== "homes") return await prepareAndDispatch();
      const saved = await loadAttempt(db, await getOutboxCommand(db, command.id));
      const people = (await readHomesParticipants(db, saved.payload)).map(({ id }) => id);
      const admissionDeadline = Math.min(Date.parse(deadline), Date.parse(command.leaseExpiresAt ?? ""), Date.parse(saved.expiresAt));
      const originalBudget = admissionDeadline - Date.parse(startedAt);
      return await withHomesCapabilityDispatchGate(db, command.tenantId, people, () => prepareAndDispatch(people),
        () => Math.min(admissionDeadline - Date.parse(now()), originalBudget - (performance.now() - dispatchStarted)));
    } catch (error) {
      if (error instanceof HomesCapabilityDispatchGateTimeout) throw new DurableOutboxPreDispatchError("stale");
      if (error instanceof PlatformDomainConfirmationError) throw new DurableOutboxPreDispatchError("policy_denied");
      if (error instanceof CapabilityValidationError) throw new DurableOutboxPreDispatchError(error.code);
      if (isRetryableDurablePreDispatchDatabaseError(error)) throw new DurableOutboxPreDispatchError("retryable_pre_dispatch", true);
      throw error;
    }
  }

  /**
   * Managed reminder dispatch: commit the marker, then start through the caller-owned final guard, then settle the
   * exact reference with verified evidence for the original claim. Only pinned bindings may use it; a refused start
   * leaves the marker for recovery with zero starts and no resend.
   */
  async function dispatchManaged(
    command: CapabilityCommand,
    start: (
      intent: CapabilityIntent<TInput>, deadline: string, originalAttempt: string,
      verifyClaim: (transaction: AppDatabase) => Promise<string | undefined>,
    ) => Promise<{ attemptId: string } | undefined>,
  ): Promise<{ providerReference: string; response: unknown; evidence: DurableOutboxEvidence }> {
    if (!registryPin) throw new CapabilityValidationError("unsupported");
    const startedAt = now();
    const deadline = new Date(Date.parse(startedAt) + dispatchTimeoutMs).toISOString();
    let intent: CapabilityIntent<TInput> | undefined;
    let leaseExpiresAt: string | undefined;
    let marked: boolean;
    try {
      marked = await markDurableOutboxDispatchStarted(db, command, now(), deadline, {
        clock: now,
        lockScope: async (tx) => {
          if (!admit) return;
          const saved = await loadAttempt(tx, await getOutboxCommand(tx, command.id));
          if (!await admit(tx, saved.payload, "mark")) throw new DurableOutboxPreDispatchError("policy_denied");
        },
        prepare: async (tx, current) => {
          const saved = await loadAttempt(tx, current);
          const decision = await checkPolicy(tx, saved.payload);
          if (decision !== "allowed") {
            throw new DurableOutboxPreDispatchError(decision, decision === "rate_limited" || decision === "retryable_pre_dispatch");
          }
          const time = now();
          if (time >= saved.expiresAt || !current.leaseExpiresAt || time >= current.leaseExpiresAt || time >= deadline) {
            throw new CapabilityValidationError("stale");
          }
          checkQuote(saved.payload, time);
          intent = saved.payload;
          leaseExpiresAt = current.leaseExpiresAt;
        },
      });
    } catch (error) {
      // Nothing started: a refusal here is a known unsent command, not an ambiguous provider outcome.
      if (error instanceof PlatformDomainConfirmationError) throw new DurableOutboxPreDispatchError("policy_denied");
      if (error instanceof CapabilityValidationError) throw new DurableOutboxPreDispatchError(error.code);
      if (isRetryableDurablePreDispatchDatabaseError(error)) throw new DurableOutboxPreDispatchError("retryable_pre_dispatch", true);
      throw error;
    }
    if (!marked || !intent || !leaseExpiresAt) throw new DurableOutboxPreDispatchError("stale");
    const pin = intent.registryPin;
    if (!pin || pin.operationKey !== registryPin.operationKey) throw new CapabilityValidationError("unsupported");
    const originalAttempt = command.leaseOwner;
    if (!originalAttempt) throw new CapabilityValidationError("stale");
    const approved = intent;
    const started = await start(approved, deadline, originalAttempt,
      (tx) => verifyMarkedClaim(tx, command, approved, deadline));
    if (!started) throw new AmbiguousProviderError("Managed reminder did not start.");
    const reference = capabilityReference(started.attemptId);
    const recorded = await recordDurableOutboxDispatchReference(db, command, reference);
    if (recorded === "refused" || recorded === "conflict") {
      throw new AmbiguousProviderError("Provider reference requires review.", reference);
    }
    const evidence = await verifyEvidence(db, command.id, "succeeded", now, reference, originalAttempt);
    if (!("verified" in evidence)) throw new AmbiguousProviderError("Provider outcome requires verification.", reference);
    return { providerReference: reference, response: { status: "confirmed", output: contract.output({ reminderId: reference }) }, evidence };
  }

  /**
   * Final-guard re-read, run after the authority locks: approval first, then the outbox row under lock. The command
   * must still be this claim's marked, unerased, unexpired attempt with the approved terms and pin. Returns the
   * first instant its approval, lease or deadline expires, so the caller can compare again just before starting.
   */
  async function verifyMarkedClaim(
    tx: AppDatabase, command: CapabilityCommand, approved: CapabilityIntent<TInput>, deadline: string,
  ): Promise<string | undefined> {
    try {
      await tx.queryOne(
        "SELECT id FROM platform_pending_confirmations WHERE id = $1 AND tenant_id = $2 AND domain = $3 FOR SHARE",
        [command.actionId, command.tenantId, domain]);
      await tx.queryOne("SELECT id FROM outbox_commands WHERE id = $1 FOR UPDATE", [command.id]);
      const current = await getOutboxCommand(tx, command.id);
      const saved = await loadAttempt(tx, current);
      const marker = durableOutboxDispatchMarker(current);
      const time = now();
      if (current.status !== "processing" || current.privacyErasedAt || current.leaseOwner !== command.leaseOwner
          || !current.leaseExpiresAt || current.leaseExpiresAt <= time || marker?.attempt !== command.leaseOwner
          || marker?.deadline !== deadline || deadline <= time || saved.expiresAt <= time
          || current.registryRevocationFence !== approved.registryPin?.revocationFence
          || !isDeepStrictEqual(saved.payload, approved)) return undefined;
      checkQuote(saved.payload, time);
      if (await checkPolicy(tx, saved.payload) !== "allowed") return undefined;
      // Canonical UTC instants order as strings.
      return [saved.expiresAt, current.leaseExpiresAt, deadline].sort()[0];
    } catch (error) {
      if (error instanceof CapabilityValidationError || error instanceof PlatformDomainConfirmationError) return undefined;
      throw error;
    }
  }

  const verifyEvidence = createDurableOutboxEvidenceVerifier(async (command, marker, outcome, reference) => {
    const { payload: intent } = await loadAttempt(db, command);
    if (outcome === "not_received") {
      if (!nonReceipt || command.providerReference || reference !== undefined) return undefined;
      const finalityAtMs = Date.parse(marker.deadline) + nonReceipt.maximumArrivalDelayMs;
      if (!Number.isFinite(finalityAtMs) || Date.parse(now()) < finalityAtMs) return undefined;
      const proof = await nonReceipt.lookup(structuredClone(intent), marker.deadline);
      return proof?.final && matchesAttempt(proof, intent)
        ? { observedAt: proof.observedAt, connectionGeneration, finalityAt: new Date(finalityAtMs).toISOString() }
        : undefined;
    }
    if (reference === undefined || (command.providerReference && command.providerReference !== reference)) return undefined;
    capabilityReference(reference);
    const receipt = await verify?.(structuredClone(intent), reference, marker.attempt);
    return receipt?.outcome === outcome && receipt.reference === reference && matchesAttempt(receipt, intent)
      ? { observedAt: receipt.observedAt, providerReference: reference, connectionGeneration }
      : undefined;
  });

  function verifyReceipt(commandId: string, reference: string, outcome: ReceiptOutcome) {
    return verifyEvidence(db, commandId, outcome, now, reference);
  }

  function verifyNotReceived(commandId: string) {
    return verifyEvidence(db, commandId, "not_received", now);
  }

  return { reference, bindingKey, review, execute, dispatch, dispatchManaged, provesStoredAttempt, verifyReceipt, verifyNotReceived };
}

function capabilityOutboxResult<T>(result: ProviderCallResult<T>) {
  if (result.status === "uncertain_outcome") {
    throw new AmbiguousProviderError("Provider outcome requires verification.", result.reference, result);
  }
  if (result.status === "confirmed") {
    const { evidence, ...response } = result;
    return { providerReference: response.receipt.reference, response, evidence };
  }
  throw new AmbiguousProviderError("Provider outcome requires verification after dispatch started.");
}
