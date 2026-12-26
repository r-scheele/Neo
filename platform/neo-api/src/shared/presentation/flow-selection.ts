/**
 * Flow selection.
 *
 * A WhatsApp Flow is emitted only when the caller explicitly declares it published and
 * supported for the current route, environment and purpose. Nothing here generates or
 * publishes a Flow — it only checks the caller's declaration against a flow id. The engine
 * never invents a flow id or a flow token; both come from the caller.
 */

export type FlowRouteContext = Readonly<{
  route: string;
  environment: string;
  /** The interaction purpose (or capability id) a published Flow is bound to. */
  purpose: string;
}>;

export type DeclaredFlow = Readonly<{
  flowId: string;
  routes: readonly string[];
  environments: readonly string[];
  purposes: readonly string[];
}>;

/** True only when a declared flow matches the exact flow id and route+environment+purpose context. */
export function isDeclaredFlow(
  flowId: string,
  declared: readonly DeclaredFlow[],
  context: FlowRouteContext,
): boolean {
  return declared.some((flow) =>
    flow.flowId === flowId
    && flow.routes.includes(context.route)
    && flow.environments.includes(context.environment)
    && flow.purposes.includes(context.purpose),
  );
}

/** Convenience for declaring one published Flow for a single route+environment+purpose tuple. */
export function declareFlow(flowId: string, route: string, environment: string, purpose: string): DeclaredFlow {
  return Object.freeze({ flowId, routes: [route], environments: [environment], purposes: [purpose] });
}
