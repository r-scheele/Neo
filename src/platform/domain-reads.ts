import {
  compileDomainToolPlan,
  type CompiledDomainToolStep,
  type DomainToolRegistration,
} from "./domain-tools";

export type PlatformReadAuthorizationDecision =
  | { allowed: true }
  | { allowed: false; blocker: string };

export type DomainReadExecution<TToolName extends string, TFact> = {
  tool: TToolName;
  status: "executed" | "blocked" | "deferred_action";
  fact?: TFact;
  blocker?: string;
};

export type DomainReadHandlerResult<TFact> =
  | { status: "executed"; fact: TFact }
  | { status: "blocked"; blocker: string };

type DomainReadContext<
  TDomain extends string,
  TToolName extends string,
  TAuthorization extends string,
  TConfirmation extends string,
  TIdempotency extends string,
  TContext,
> = {
  domain: TDomain;
  tool: TToolName;
  definition: CompiledDomainToolStep<TToolName, TAuthorization, TConfirmation, TIdempotency>;
  context: TContext;
};

export type DomainReadRuntime<
  TDomain extends string,
  TToolName extends string,
  TAuthorization extends string,
  TConfirmation extends string,
  TIdempotency extends string,
  TContext,
  TFact,
> = {
  registration: DomainToolRegistration<TDomain, TToolName, TAuthorization, TConfirmation, TIdempotency>;
  authorizationPolicies: Record<TAuthorization, (
    input: DomainReadContext<TDomain, TToolName, TAuthorization, TConfirmation, TIdempotency, TContext>,
  ) => PlatformReadAuthorizationDecision | Promise<PlatformReadAuthorizationDecision>>;
  handlers: Partial<Record<TToolName, (
    input: DomainReadContext<TDomain, TToolName, TAuthorization, TConfirmation, TIdempotency, TContext>,
  ) => DomainReadHandlerResult<TFact> | Promise<DomainReadHandlerResult<TFact>>>>;
};

export class PlatformReadExecutionError extends Error {
  constructor(
    public readonly code: "read_handler_not_registered",
    message: string,
  ) {
    super(message);
    this.name = "PlatformReadExecutionError";
  }
}

export function defineDomainReadRuntime<
  const TDomain extends string,
  const TToolName extends string,
  const TAuthorization extends string,
  const TConfirmation extends string,
  const TIdempotency extends string,
  TContext,
  TFact,
>(runtime: DomainReadRuntime<TDomain, TToolName, TAuthorization, TConfirmation, TIdempotency, TContext, TFact>): DomainReadRuntime<TDomain, TToolName, TAuthorization, TConfirmation, TIdempotency, TContext, TFact> {
  return runtime;
}

export async function executeDomainReadStep<
  TDomain extends string,
  TToolName extends string,
  TAuthorization extends string,
  TConfirmation extends string,
  TIdempotency extends string,
  TContext,
  TFact,
>(
  runtime: DomainReadRuntime<TDomain, TToolName, TAuthorization, TConfirmation, TIdempotency, TContext, TFact>,
  input: {
    step: CompiledDomainToolStep<TToolName, TAuthorization, TConfirmation, TIdempotency>;
    context: TContext;
    previousExecutions: Array<DomainReadExecution<TToolName, TFact>>;
  },
): Promise<DomainReadExecution<TToolName, TFact>> {
  if (input.step.kind === "action") {
    return { tool: input.step.tool, status: "deferred_action", blocker: "requires_confirmed_action_path" };
  }

  const failedDependency = input.step.dependencies.find((dependency) => input.previousExecutions.some(
    (execution) => execution.tool === dependency && execution.status === "blocked",
  ));
  if (failedDependency) {
    return { tool: input.step.tool, status: "blocked", blocker: `dependency_failed:${failedDependency}` };
  }

  const policyInput = {
    domain: runtime.registration.domain,
    tool: input.step.tool,
    definition: input.step,
    context: input.context,
  };
  const authorization = await runtime.authorizationPolicies[input.step.authorization](policyInput);
  if (!authorization.allowed) {
    return { tool: input.step.tool, status: "blocked", blocker: authorization.blocker };
  }

  const handler = runtime.handlers[input.step.tool];
  if (!handler) {
    throw new PlatformReadExecutionError(
      "read_handler_not_registered",
      `No read handler is registered for ${runtime.registration.domain}:${input.step.tool}.`,
    );
  }
  const result = await handler(policyInput);
  return result.status === "executed"
    ? { tool: input.step.tool, status: "executed", fact: result.fact }
    : { tool: input.step.tool, status: "blocked", blocker: result.blocker };
}

export async function executeDomainReadPlan<
  TDomain extends string,
  TToolName extends string,
  TAuthorization extends string,
  TConfirmation extends string,
  TIdempotency extends string,
  TContext,
  TFact,
>(
  runtime: DomainReadRuntime<TDomain, TToolName, TAuthorization, TConfirmation, TIdempotency, TContext, TFact>,
  input: { requiredTools: TToolName[]; context: TContext },
): Promise<{
  plan: Array<CompiledDomainToolStep<TToolName, TAuthorization, TConfirmation, TIdempotency>>;
  executions: Array<DomainReadExecution<TToolName, TFact>>;
  context: TContext;
}> {
  const plan = compileDomainToolPlan(runtime.registration, input.requiredTools);
  const executions: Array<DomainReadExecution<TToolName, TFact>> = [];
  for (const step of plan) {
    executions.push(await executeDomainReadStep(runtime, {
      step,
      context: input.context,
      previousExecutions: executions,
    }));
  }
  return { plan, executions, context: input.context };
}
