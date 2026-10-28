import type {
  DomainToolDefinition,
  DomainToolRegistration,
} from "./domain-tools";

export type PlatformActionLifecycleStage =
  | "registration"
  | "authorization"
  | "confirmation"
  | "idempotency"
  | "execution"
  | "fact_capture";

export type PlatformActionPolicyDecision =
  | { allowed: true }
  | { allowed: false; code: string; message: string };

export type DomainActionPolicyContext<
  TDomain extends string,
  TToolName extends string,
  TAuthorization extends string,
  TConfirmation extends string,
  TIdempotency extends string,
  TEvidence extends { kind: string },
> = {
  domain: TDomain;
  tool: TToolName;
  definition: DomainToolDefinition<TToolName, TAuthorization, TConfirmation, TIdempotency>;
  evidence: TEvidence;
};

type DomainActionPolicy<
  TDomain extends string,
  TToolName extends string,
  TAuthorization extends string,
  TConfirmation extends string,
  TIdempotency extends string,
  TEvidence extends { kind: string },
> = (
  context: DomainActionPolicyContext<TDomain, TToolName, TAuthorization, TConfirmation, TIdempotency, TEvidence>,
) => PlatformActionPolicyDecision | Promise<PlatformActionPolicyDecision>;

export type DomainActionRuntime<
  TDomain extends string,
  TToolName extends string,
  TAuthorization extends string,
  TConfirmation extends string,
  TIdempotency extends string,
  TEvidence extends { kind: string },
> = {
  registration: DomainToolRegistration<TDomain, TToolName, TAuthorization, TConfirmation, TIdempotency>;
  authorizationPolicies: Record<TAuthorization, DomainActionPolicy<TDomain, TToolName, TAuthorization, TConfirmation, TIdempotency, TEvidence>>;
  confirmationPolicies: Record<TConfirmation, DomainActionPolicy<TDomain, TToolName, TAuthorization, TConfirmation, TIdempotency, TEvidence>>;
  idempotencyPolicies: Record<TIdempotency, DomainActionPolicy<TDomain, TToolName, TAuthorization, TConfirmation, TIdempotency, TEvidence>>;
};

export class PlatformActionExecutionError extends Error {
  constructor(
    public readonly stage: PlatformActionLifecycleStage,
    public readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = "PlatformActionExecutionError";
  }
}

export function defineDomainActionRuntime<
  const TDomain extends string,
  const TToolName extends string,
  const TAuthorization extends string,
  const TConfirmation extends string,
  const TIdempotency extends string,
  const TEvidence extends { kind: string },
>(runtime: DomainActionRuntime<TDomain, TToolName, TAuthorization, TConfirmation, TIdempotency, TEvidence>): DomainActionRuntime<TDomain, TToolName, TAuthorization, TConfirmation, TIdempotency, TEvidence> {
  return runtime;
}

async function enforcePolicy<
  TDomain extends string,
  TToolName extends string,
  TAuthorization extends string,
  TConfirmation extends string,
  TIdempotency extends string,
  TEvidence extends { kind: string },
>(
  stage: Extract<PlatformActionLifecycleStage, "authorization" | "confirmation" | "idempotency">,
  policy: DomainActionPolicy<TDomain, TToolName, TAuthorization, TConfirmation, TIdempotency, TEvidence> | undefined,
  context: DomainActionPolicyContext<TDomain, TToolName, TAuthorization, TConfirmation, TIdempotency, TEvidence>,
): Promise<void> {
  if (!policy) {
    throw new PlatformActionExecutionError(
      stage,
      "policy_not_registered",
      `No ${stage} policy is registered for ${context.domain}:${context.tool}.`,
    );
  }
  const decision = await policy(context);
  if (!decision.allowed) {
    throw new PlatformActionExecutionError(stage, decision.code, decision.message);
  }
}

export async function executeDomainAction<
  TDomain extends string,
  TToolName extends string,
  TAuthorization extends string,
  TConfirmation extends string,
  TIdempotency extends string,
  TEvidence extends { kind: string },
  TValue,
  TFact,
>(
  runtime: DomainActionRuntime<TDomain, TToolName, TAuthorization, TConfirmation, TIdempotency, TEvidence>,
  input: {
    tool: TToolName;
    evidence: TEvidence;
    execute: () => Promise<TValue>;
    captureFact: (value: TValue) => TFact;
  },
): Promise<{ value: TValue; fact: TFact; lifecycle: PlatformActionLifecycleStage[] }> {
  const definition = runtime.registration.tools[input.tool];
  if (!definition) {
    throw new PlatformActionExecutionError(
      "registration",
      "tool_not_registered",
      `${input.tool} is not registered for domain ${runtime.registration.domain}.`,
    );
  }
  if (definition.kind !== "action") {
    throw new PlatformActionExecutionError(
      "registration",
      "tool_not_action",
      `${input.tool} is not a registered domain action.`,
    );
  }

  const context = {
    domain: runtime.registration.domain,
    tool: input.tool,
    definition,
    evidence: input.evidence,
  };
  const lifecycle: PlatformActionLifecycleStage[] = [];

  await enforcePolicy("authorization", runtime.authorizationPolicies[definition.authorization], context);
  lifecycle.push("authorization");
  await enforcePolicy("confirmation", runtime.confirmationPolicies[definition.confirmation], context);
  lifecycle.push("confirmation");
  await enforcePolicy("idempotency", runtime.idempotencyPolicies[definition.idempotency], context);
  lifecycle.push("idempotency");

  const value = await input.execute();
  lifecycle.push("execution");
  const fact = input.captureFact(value);
  lifecycle.push("fact_capture");
  return { value, fact, lifecycle };
}
