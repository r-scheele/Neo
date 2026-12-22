import { isDeepStrictEqual } from "node:util";
import type { AppDatabase } from "../db";
import {
  AmbiguousProviderError, DurableOutboxPreDispatchError, enqueueOutboxCommand, getOutboxCommand, lockMessageClaim,
  markDurableOutboxDispatchStarted, NEO_PROVIDER_CAPABILITY,
  recordDurableOutboxDispatchReference, type OutboxCommand,
} from "../durable-queue";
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

export type CapabilityScope = {
  tenantId: string;
  actorId: string;
  subjectId: string;
  sessionId: string;
  purpose: string;
  revision: string;
  idempotencyKey: string;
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
  invoke(intent: Readonly<CapabilityIntent<TInput>>): Promise<ProviderCapabilityReply>;
}>;

export type CapabilityResult<T> =
  | CapabilityFailure
  | { status: "read"; output: T }
  | { status: "confirmed"; dispatch: "sent"; output: T; receipt: Receipt }
  | {
    status: "uncertain_outcome"; dispatch: "sent" | "unknown";
    targetId: string; idempotencyKey: string; reference?: string;
  };

export type CapabilityAuthority<TInput> = (
  db: AppDatabase, intent: Readonly<CapabilityIntent<TInput>>,
) => Promise<"allowed" | "policy_denied" | "not_eligible" | "stale" | "rate_limited" | "retryable_pre_dispatch">;

type Approval = { id: string; token: string; eventId: string };
type Queued = { status: "queued"; commandId: string };
type ReceiptOutcome = "succeeded" | "failed";
type AbsentReceipt = Omit<Receipt, "reference">;
export class UnsupportedCapabilityOwnerError extends CapabilityValidationError {
  constructor(readonly owner: ProviderCapabilityBinding<unknown>["owner"]) {
    super("unsupported");
    this.name = "UnsupportedCapabilityOwnerError";
  }
}
type CapabilityCommand = OutboxCommand<unknown, string>;
type VerifyReceipt<T> = (
  intent: Readonly<CapabilityIntent<T>>, reference: string,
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
  return {
    id: payload.capabilityId as CapabilityReference["id"], version: command.commandContractVersion,
    targetId: command.provider, adapterVersion: payload.adapterVersion, connectionGeneration: payload.connectionGeneration,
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
    verifyNotReceived?: (intent: Readonly<CapabilityIntent<NoInfer<TInput>>>) => Promise<AbsentReceipt | undefined>;
  } = {},
) {
  const contract = defineProviderCapability(definition);
  const reference = Object.freeze({ id: contract.id, version: contract.version });
  const { targetId, adapterVersion, connectionGeneration, providerState, invoke, owner, dispatchTimeoutMs } = adapter;
  const [domain, tool] = contract.id.split(".");
  if (["commerce", "personal"].some((blocked) => domain === blocked || domain.startsWith(`${blocked}-`))
      || (domain === "homes" ? owner !== "homes" : owner !== "workspace")) {
    throw new UnsupportedCapabilityOwnerError(owner);
  }
  const bindingKey = Object.freeze({ ...reference, targetId, adapterVersion, connectionGeneration });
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
  const now = () => clock().toISOString();

  function makeIntent(request: CapabilityRequest, approvalExpiresAt: string | null = null): CapabilityIntent<TInput> {
    if (providerState === "disabled") throw new CapabilityValidationError("unsupported");
    if (Object.hasOwn(request, "quote") && request.quote === undefined) throw new CapabilityValidationError();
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
    };
    if ((contract.effect === "financial" && intent.quote?.total.status !== "known")
        || (intent.quote && !matchesQuote(intent.quote, intent))) throw new CapabilityValidationError();
    return intent;
  }

  function checkQuote(intent: CapabilityIntent<TInput>, time: string): void {
    if (intent.quote) assertFreshCapabilityQuote(intent.quote, time);
  }

  function checkPolicy(database: AppDatabase, intent: CapabilityIntent<TInput>) {
    return evaluateDomainPolicy(policy, domain, "authorize", { db: database, intent: structuredClone(intent) });
  }

  function matchesAttempt(receipt: AbsentReceipt, intent: CapabilityIntent<TInput>): boolean {
    return receipt.targetId === targetId
      && receipt.connectionGeneration === connectionGeneration && receipt.revision === intent.revision
      && receipt.idempotencyKey === intent.idempotencyKey && capabilityInstant(receipt.observedAt) <= now();
  }

  function uncertain(intent: CapabilityIntent<TInput>, dispatch: "sent" | "unknown", reference?: string): CapabilityResult<TOutput> {
    return {
      status: "uncertain_outcome", dispatch, targetId, idempotencyKey: intent.idempotencyKey,
      ...(reference === undefined ? {} : { reference }),
    };
  }

  async function callProvider(
    intent: CapabilityIntent<TInput>, rememberReference?: (reference: string) => Promise<void>,
  ): Promise<CapabilityResult<TOutput>> {
    let reply: ProviderCapabilityReply;
    try {
      reply = await invoke(structuredClone(intent));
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
            await rememberReference?.(receipt.reference);
            const verified = await verify?.(structuredClone(intent), receipt.reference);
            if (verified?.outcome === "succeeded" && verified.reference === receipt.reference && matchesAttempt(verified, intent)) {
              return { status: "confirmed", dispatch: "sent", receipt, output: capabilityJson(contract.output(reply.output)) };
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
    const decision = await checkPolicy(db, intent);
    if (decision !== "allowed") return failed(decision);
    const approvalExpiresAt = intent.quote ? [
        expiresAt, intent.quote.expiresAt,
        new Date(Math.min(Date.parse(intent.quote.evidence.observedAt) + intent.quote.freshnessMs,
          Date.parse(expiresAt))).toISOString(),
      ].sort()[0] : expiresAt;
    const { confirmation: saved, token } = await createDomainConfirmation(db, confirmation, {
      ...intent, actionType: tool, payload: { ...intent, approvalExpiresAt }, displayedSummary: summary,
      subjectType: owner === "homes" ? "homes_provider_capability" : undefined,
      expiresAt: approvalExpiresAt, now: time,
    });
    return { status: "review" as const, id: saved.id, token };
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
        if (saved.status === "completed" && saved.confirmationEventId === approval.eventId) return saved.result as Queued;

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
        });
        // A collision within the approved scope rolls back the approval claim.
        if (duplicate) throw new CapabilityValidationError();
        const result = { status: "queued", commandId: command.id } as const;
        await completeDomainConfirmation(tx, confirmation, { tenantId: intent.tenantId, id: claimed.id, result, now: time });
        return result;
      });
    } catch (error) {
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

  async function dispatch(command: CapabilityCommand) {
    const prepared = await db.transaction(async (tx) => {
      const expiry = await lockMessageClaim(tx, command);
      if (!expiry || expiry <= now()) return failed("stale");
      const claimed = await getOutboxCommand(tx, command.id);
      try {
        const saved = await loadAttempt(tx, claimed);
        const decision = await checkPolicy(tx, saved.payload);
        if (decision !== "allowed") return failed(decision);
        const time = now();
        if (time >= saved.expiresAt) return failed("stale");
        checkQuote(saved.payload, time);
        const deadline = new Date(Date.parse(time) + dispatchTimeoutMs).toISOString();
        if (!await markDurableOutboxDispatchStarted(tx, claimed, time, deadline)) return failed("stale");
        return { saved, expiry, deadline };
      } catch (error) {
        if (error instanceof PlatformDomainConfirmationError) return failed("policy_denied");
        if (error instanceof CapabilityValidationError) return failedValidation(error);
        throw error;
      }
    }, { requireTopLevel: true });
    if ("status" in prepared) {
      throw new DurableOutboxPreDispatchError(prepared.code, prepared.code === "rate_limited" || prepared.code === "retryable_pre_dispatch");
    }
    const { saved, expiry, deadline } = prepared;
    const time = now();
    if (time >= expiry || time >= deadline || time >= saved.expiresAt) return capabilityOutboxResult(uncertain(saved.payload, "unknown"));

    const remember = (reference: string) => recordDurableOutboxDispatchReference(db, command, reference);
    const delivery = callProvider(saved.payload, remember).then(async (result) => {
      const providerReference = result.status === "confirmed" ? result.receipt.reference
        : result.status === "uncertain_outcome" ? result.reference : undefined;
      if (providerReference) await remember(providerReference);
      return result;
    });
    let timeout: ReturnType<typeof setTimeout> | undefined;
    try {
      const deadlineReached = new Promise<CapabilityResult<TOutput>>((resolve) => {
        timeout = setTimeout(() => resolve(uncertain(saved.payload, "unknown")), Date.parse(deadline) - Date.parse(time));
      });
      // Keep the late reference write alive, but release the worker at the deadline.
      return capabilityOutboxResult(await Promise.race([delivery, deadlineReached]));
    } finally {
      clearTimeout(timeout);
    }
  }

  async function verifyReceipt(
    commandId: string,
    candidateReference: string,
    outcome: ReceiptOutcome,
  ) {
    const command = await getOutboxCommand(db, commandId);
    if (command.privacyErasedAt) return { status: "erased", outcome: "unknown" } as const;
    const reference = capabilityReference(candidateReference);
    if (command.status !== "reconciling" || (command.providerReference && command.providerReference !== reference)) {
      throw new CapabilityValidationError();
    }
    const { payload: intent } = await loadAttempt(db, command);
    const receipt = await verify?.(structuredClone(intent), reference);
    if (!receipt || receipt.outcome !== outcome || receipt.reference !== reference || !matchesAttempt(receipt, intent)) {
      throw new CapabilityValidationError();
    }
    return { verified: true as const, commandId, contractVersion: contract.version, providerReference: reference, outcome };
  }

  async function verifyNotReceived(commandId: string) {
    const command = await getOutboxCommand(db, commandId);
    if (command.privacyErasedAt) return { status: "erased", outcome: "unknown" } as const;
    if (command.status !== "reconciling" || command.providerReference) throw new CapabilityValidationError();
    const { payload: intent } = await loadAttempt(db, command);
    const marker = command.response as { deadline?: string } | undefined;
    const deadline = capabilityInstant(marker?.deadline);
    const evidence = await options.verifyNotReceived?.(structuredClone(intent));
    if (!evidence || !matchesAttempt(evidence, intent) || evidence.observedAt < deadline) throw new CapabilityValidationError();
    return { verified: true as const, commandId, contractVersion: contract.version, outcome: "not_received" as const };
  }

  return { reference, bindingKey, review, execute, dispatch, verifyReceipt, verifyNotReceived };
}

function capabilityOutboxResult<T>(result: CapabilityResult<T>) {
  if (result.status === "uncertain_outcome") {
    throw new AmbiguousProviderError("Provider outcome requires verification.", result.reference, result);
  }
  if (result.status === "confirmed") return { providerReference: result.receipt.reference, response: result };
  throw new AmbiguousProviderError("Provider outcome requires verification after dispatch started.");
}
