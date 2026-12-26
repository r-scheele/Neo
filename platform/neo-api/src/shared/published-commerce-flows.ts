/**
 * Which configured Commerce Flows this conversation may use.
 *
 * Meta publishes a Flow inside one WhatsApp Business Account, and the configured Flow ids belong to
 * `META_WHATSAPP_BUSINESS_ACCOUNT_ID`. A Commerce number on any other account cannot open them, so
 * its conversation gets no Flow id and takes the handler's existing reply for a missing Flow.
 */
import type { RuntimeEnv } from "./env";
import type { ChannelRoute } from "./platform/channel-routing";
import { isDeclaredFlow, type DeclaredFlow } from "./presentation/flow-selection";

const COMMERCE_FLOWS = [
  { key: "addressFlowId", env: "META_WHATSAPP_ADDRESS_FLOW_ID", purpose: "commerce.delivery_address" },
  { key: "paymentFlowId", env: "META_WHATSAPP_PAYMENT_FLOW_ID", purpose: "commerce.payment_method" },
  { key: "buyerCheckoutFlowId", env: "META_WHATSAPP_BUYER_CHECKOUT_FLOW_ID", purpose: "commerce.buyer_checkout" },
  { key: "verificationFlowId", env: "META_WHATSAPP_VERIFICATION_FLOW_ID", purpose: "commerce.seller_verification" },
] as const;

export type CommerceFlowIds = Partial<Record<(typeof COMMERCE_FLOWS)[number]["key"], string>>;

/** Undefined when no publishing account is configured: there is then nothing to check a route against. */
export function declaredCommerceFlows(
  env: Pick<RuntimeEnv, "APP_ENV" | "META_WHATSAPP_BUSINESS_ACCOUNT_ID" | (typeof COMMERCE_FLOWS)[number]["env"]>,
  routes: Iterable<ChannelRoute>,
): DeclaredFlow[] | undefined {
  const accountId = env.META_WHATSAPP_BUSINESS_ACCOUNT_ID;
  if (!accountId) return undefined;
  const routeIds = [...routes].filter((route) => route.enabled && route.domain === "commerce" && route.accountId === accountId)
    .map((route) => route.routeId);
  const configured = COMMERCE_FLOWS.filter((flow) => env[flow.env]).map((flow) => flow.env);
  if (configured.length && !routeIds.length) {
    // Called once at startup: without this, every conversation silently loses its Flows.
    console.warn(JSON.stringify({ event: "commerce.flows.no_publishing_route", configured }));
  }
  return COMMERCE_FLOWS.flatMap((flow) => {
    const flowId = env[flow.env];
    return flowId ? [{ flowId, routes: routeIds, environments: [env.APP_ENV], purposes: [flow.purpose] }] : [];
  });
}

/** An event without a route (unrouted local setups) keeps the configured ids. */
export function publishedCommerceFlowIds(
  configured: CommerceFlowIds,
  declared: readonly DeclaredFlow[] | undefined,
  route: ChannelRoute | undefined,
): CommerceFlowIds {
  return Object.fromEntries(COMMERCE_FLOWS.map(({ key, purpose }) => {
    const flowId = configured[key];
    const usable = flowId && (!declared || !route
      || isDeclaredFlow(flowId, declared, { route: route.routeId, environment: route.environment, purpose }));
    return [key, usable ? flowId : undefined];
  }));
}
