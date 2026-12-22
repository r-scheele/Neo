import { isDeepStrictEqual } from "node:util";
import type { AppDatabase } from "../db";
import { AmbiguousProviderError, ProviderResponseError } from "../durable-queue";
import {
  claimDomainConfirmation, completeDomainConfirmation, createDomainConfirmation,
  defineDomainConfirmationRegistration, domainConfirmationToken, getDomainConfirmation,
  PlatformDomainConfirmationError,
} from "./domain-confirmation";
import {
  assertFreshCapabilityQuote, capabilityInstant, capabilityJson, capabilityReference,
  CapabilityValidationError, decodeCapabilityEvidence, decodeCapabilityQuote, defineProviderCapability,
  isCapabilityAction, type CapabilityEvidence, type CapabilityFailure, type CapabilityFailureCode,
  type CapabilityQuote, type CapabilityReference, type ProviderCapabilityContract,
} from "./domain-capability-contract";
import type { ProviderState } from "./domain-provider";
import { defineDomainPolicyRegistration, evaluateDomainPolicy } from "./domain-policy";
import type { VersionedContractId } from "./domain-tools";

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
  providerState: Exclude<ProviderState, "disabled">;
  permissions: readonly string[];
  policyVersion: VersionedContractId;
  input: T;
  quote?: CapabilityQuote;
};

type Receipt = CapabilityEvidence & { idempotencyKey: string };

export type ProviderCapabilityReply =
  | { status: "read"; output: unknown }
  | { status: "not_dispatched"; code: CapabilityFailureCode }
  | { status: "dispatched"; reference: string }
  | { status: "uncertain"; reference?: string }
  | { status: "confirmed"; output: unknown; receipt: Receipt };

export type ProviderCapabilityBinding<TInput> = Readonly<{
  contract: CapabilityReference;
  targetId: string;
  providerState: ProviderState;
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
  clock: () => Date = () => new Date(),
) {
  const contract = defineProviderCapability(definition);
  const reference = Object.freeze({ id: contract.id, version: contract.version });
  const { targetId, providerState, invoke } = adapter;
  capabilityReference(targetId);
  if (adapter.contract.id !== reference.id || adapter.contract.version !== reference.version
      || !["live", "sandbox", "test", "disabled"].includes(providerState)) {
    throw new CapabilityValidationError("unsupported");
  }
  const [domain, tool] = contract.id.split(".");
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
      payloadSchemaVersion: "neo-provider-capability-intent-v1",
      validate: (payload: CapabilityIntent<TInput>) => {
        if (!isDeepStrictEqual(payload, makeIntent(payload))) throw new CapabilityValidationError();
      },
    } },
  });
  const now = () => clock().toISOString();

  function makeIntent(request: CapabilityRequest): CapabilityIntent<TInput> {
    if (providerState === "disabled") throw new CapabilityValidationError("unsupported");
    const intent: CapabilityIntent<TInput> = {
      tenantId: capabilityReference(request.tenantId), actorId: capabilityReference(request.actorId),
      subjectId: capabilityReference(request.subjectId), sessionId: capabilityReference(request.sessionId),
      purpose: capabilityReference(request.purpose), revision: capabilityReference(request.revision),
      idempotencyKey: capabilityReference(request.idempotencyKey), contract: reference, targetId, providerState,
      permissions: contract.permissions, policyVersion: policy.policyVersion, input: capabilityJson(contract.input(request.input)),
      ...(request.quote !== undefined ? { quote: decodeCapabilityQuote(request.quote) } : {}),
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

  function uncertain(intent: CapabilityIntent<TInput>, dispatch: "sent" | "unknown", reference?: string): CapabilityResult<TOutput> {
    return {
      status: "uncertain_outcome", dispatch, targetId, idempotencyKey: intent.idempotencyKey,
      ...(reference === undefined ? {} : { reference }),
    };
  }

  async function callProvider(intent: CapabilityIntent<TInput>): Promise<CapabilityResult<TOutput>> {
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
        const receipt = { ...evidence, idempotencyKey: capabilityReference(reply.receipt.idempotencyKey) };
        if (evidence.targetId === targetId && evidence.revision === intent.revision
            && receipt.idempotencyKey === intent.idempotencyKey && evidence.observedAt <= now()) {
          try {
            return { status: "confirmed", dispatch: "sent", receipt, output: capabilityJson(contract.output(reply.output)) };
          } catch {
            return uncertain(intent, "sent", receipt.reference);
          }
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
    const { confirmation: saved, token } = await createDomainConfirmation(db, confirmation, {
      ...intent, actionType: tool, payload: intent, displayedSummary: summary,
      expiresAt: intent.quote && intent.quote.expiresAt < expiresAt ? intent.quote.expiresAt : expiresAt,
      now: time,
    });
    return { status: "review" as const, id: saved.id, token };
  }

  async function execute(
    request: CapabilityRequest, options: { replay?: boolean; approval?: Approval } = {},
  ): Promise<CapabilityResult<TOutput>> {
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

    // Commit the existing one-time claim before any network call. A stranded claim
    // means we cannot know whether dispatch happened, including after a restart.
    const attempt = await db.transaction(async (tx) => {
      try {
        const saved = await getDomainConfirmation(tx, confirmation, { tenantId: intent.tenantId, id: approval.id });
        if (!isDeepStrictEqual(saved.payload, intent) || saved.idempotencyKey !== intent.idempotencyKey
            || saved.actorId !== intent.actorId || saved.subjectId !== intent.subjectId || saved.sessionId !== intent.sessionId
            || approval.token !== domainConfirmationToken(saved)) return { result: failed("policy_denied") };
        if (saved.status === "executing" || saved.status === "completed") {
          if (saved.confirmationEventId !== approval.eventId) return { result: failed("policy_denied") };
          if (saved.status === "executing") return { result: uncertain(intent, "unknown") };
          const result = saved.result as CapabilityResult<TOutput>;
          if (result.status === "uncertain_outcome") return { result };
          const decision = await checkPolicy(tx, intent);
          return { result: decision === "allowed" ? result : failed(decision) };
        }
        const decision = await checkPolicy(tx, intent);
        if (decision !== "allowed") return { result: failed(decision) };
        const time = now();
        checkQuote(intent, time);
        const claimed = await claimDomainConfirmation(tx, confirmation, { ...intent, ...approval, confirmationEventId: approval.eventId, now: time });
        return { claimed };
      } catch (error) {
        if (error instanceof CapabilityValidationError) return { result: failedValidation(error) };
        if (!(error instanceof PlatformDomainConfirmationError)) throw error;
        if (error.code === "not_open") {
          const saved = await getDomainConfirmation(tx, confirmation, { tenantId: intent.tenantId, id: approval.id });
          if (saved.confirmationEventId === approval.eventId && saved.status === "executing") return { result: uncertain(intent, "unknown") };
          if (saved.confirmationEventId === approval.eventId && saved.status === "completed") return { result: saved.result as CapabilityResult<TOutput> };
        }
        return { result: failed(error.code === "expired" ? "stale" : "policy_denied") };
      }
    }, { requireTopLevel: true });
    if (!attempt.claimed) return attempt.result;

    let result: CapabilityResult<TOutput>;
    try {
      const time = now();
      if (time >= attempt.claimed.expiresAt) throw new CapabilityValidationError("stale");
      checkQuote(intent, time);
      result = await callProvider(intent);
    } catch (error) {
      result = failedValidation(error);
    }
    try {
      await completeDomainConfirmation(db, confirmation, { tenantId: intent.tenantId, id: approval.id, result, now: now() });
    } catch {
      if (result.status === "confirmed") return uncertain(intent, "sent", result.receipt.reference);
      if (result.status !== "uncertain_outcome") return uncertain(intent, "unknown");
    }
    return result;
  }

  return { reference, review, execute };
}

/** Use the current worker's reconciliation path for acknowledgements and lost replies. */
export function capabilityOutboxResult<T>(result: CapabilityResult<T>) {
  if (result.status === "uncertain_outcome") {
    throw new AmbiguousProviderError("Provider outcome requires verification.", result.reference, result);
  }
  if (result.status === "confirmed") return { providerReference: result.receipt.reference, response: result };
  throw new ProviderResponseError("Provider action did not complete.", result.status === "failed" ? result : failed("invalid"));
}
