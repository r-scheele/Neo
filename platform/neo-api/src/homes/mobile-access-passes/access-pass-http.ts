import type { RuntimeEnv } from "../../shared/env";
import type { AppDatabase } from "../../shared/db";
import type { HomesMobileRouteContext } from "../homes-mobile-router";
import {
  homesAccessBenefitPresentations,
  homesAccessBenefitSnapshot,
  homesAccessDeliveryPolicy,
  homesAccessPolicyForBenefits,
  homesAccessSearchCapacity,
  type HomesAccessBenefitPresentation,
  type HomesAccessBenefitSnapshot,
  type HomesAccessDeliveryPolicy,
} from "./access-pass-entitlements";
import {
  activateHomesAccessCheckout,
  applyHomesAccessCheckoutWebhook,
  createSandboxHomesAccessCheckoutProvider,
  HomesAccessWebhookError,
  getHomesAccessCheckout,
  listHomesAccessCheckouts,
  startHomesAccessCheckout,
  unavailableHomesAccessCheckoutProvider,
  type HomesAccessCheckout,
  type HomesAccessCheckoutProvider,
  type HomesAccessWebhookVerifier,
} from "./access-pass-checkout";
import { listHomesAccessOffers, type HomesAccessOffer } from "./access-pass-offers";

export type HomesAccessPassRequest = {
  method: string;
  /** Path below the mount point, for example `/checkouts/abc/activate`. */
  path: string;
  query?: Record<string, string | undefined>;
  body?: unknown;
  headers?: Record<string, string | undefined>;
  /** The participant the host resolved from the authenticated session. */
  participantId?: string;
};

export type HomesAccessPassResponse = { status: number; body: unknown; signatureRejected?: true };

/**
 * Local preview only: when the mock payment provider is selected and a sandbox
 * secret is configured, the app's checkout can be completed through the same
 * signed-callback boundary the real provider uses. Production never reaches
 * this branch, so an unconfigured provider still answers 503.
 */
function localSandboxCheckout(env: RuntimeEnv): ReturnType<typeof createSandboxHomesAccessCheckoutProvider> | undefined {
  if (env.APP_ENV !== "local" || !env.MOCK_PAYMENT_PROVIDER || (env.MOCK_PAYMENT_PROVIDER_EXPLICIT ?? env.MOCK_PAYMENT_PROVIDER) !== true) return undefined;
  const secret = env.HOMES_ACCESS_SANDBOX_SECRET?.trim();
  if (!secret) return undefined;
  return createSandboxHomesAccessCheckoutProvider({ secret });
}

/** Canonical app requests use the shared session; signed callbacks stay on the provider boundary. */
export async function handleHomesMobileAccessPassRoute(ctx: HomesMobileRouteContext): Promise<boolean> {
  const prefix = "/api/homes/access-passes";
  if (ctx.pathname !== prefix && !ctx.pathname.startsWith(`${prefix}/`)) return false;
  const path = ctx.pathname.slice(prefix.length) || "/";
  const sandbox = localSandboxCheckout(ctx.env);
  if (path === "/webhook") {
    if (!sandbox) {
      ctx.sendJson(503, { error: "No payment provider callback is configured." });
      return true;
    }
    const handle = createHomesAccessPassRoutes({ db: ctx.db, tenantId: "neo-homes", enabled: true, verifier: sandbox.verifier });
    const headers: Record<string, string | undefined> = {};
    for (const [key, value] of Object.entries(ctx.req.headers)) {
      headers[key] = Array.isArray(value) ? value.join(",") : value;
    }
    // The provider signs the exact bytes it sent; never re-serialise before verifying.
    const rawBody = ctx.readRawBody ? await ctx.readRawBody() : JSON.stringify(await ctx.readJsonBody());
    const response = await handle({
      method: ctx.method,
      path,
      body: rawBody,
      headers,
    });
    if (response.signatureRejected && await ctx.callback?.rejectInvalidSignature()) return true;
    ctx.sendJson(response.status, response.body);
    return true;
  }
  const session = await ctx.requireSession();
  const handle = createHomesAccessPassRoutes({
    db: ctx.db,
    tenantId: session.tenantId,
    enabled: ctx.env.HOMES_URGENCY_ACCESS_ENABLED ?? false,
    ...(sandbox ? { provider: sandbox.provider, verifier: sandbox.verifier } : {}),
  });
  const response = await handle({
    method: ctx.method,
    path,
    participantId: session.participantId,
    ...(ctx.method === "POST" ? { body: await ctx.readJsonBody() } : {}),
  });
  ctx.sendJson(response.status, response.body);
  return true;
}

export type HomesAccessPassRouteOptions = {
  db: AppDatabase;
  tenantId: string;
  /** The deployment flag. Urgency access stays off until it is turned on. */
  enabled: boolean;
  provider?: HomesAccessCheckoutProvider;
  verifier?: HomesAccessWebhookVerifier;
  /** Where a provider should send its signed callback. */
  webhookCallbackUrl?: string;
};

export type HomesAccessPassOverview = {
  offers: Array<HomesAccessOfferView>;
  /** The participant's unfinished checkout, when there is one. */
  openCheckout: HomesAccessCheckoutView | null;
  activePass: { benefits: HomesAccessBenefitPresentation[]; grants: HomesAccessBenefitSnapshot["grants"]; expiresAt?: string } | null;
  policy: HomesAccessDeliveryPolicy;
  capacity: { active: number; allowed: number; extraActiveSearches: number };
};

export type HomesAccessOfferView = {
  id: string;
  title: string;
  summary: string;
  productCode: string;
  productVersion: number;
  durationHours: number;
  amountMinorUnits: number;
  currency: string;
  benefits: HomesAccessBenefitPresentation[];
};

export type HomesAccessCheckoutView = {
  id: string;
  status: HomesAccessCheckout["status"];
  offerId: string;
  offerTitle: string;
  durationHours: number;
  amountMinorUnits: number;
  currency: string;
  benefits: HomesAccessBenefitPresentation[];
  provider?: string;
  providerCheckoutUrl?: string;
  failureCode?: string;
  expiresAt: string;
  paidAt?: string;
  activatedAt?: string;
  refundedAt?: string;
  grantExpiresAt?: string;
  createdAt: string;
};

const JSON_HEADERS = { "content-type": "application/json" };

/**
 * The feature's HTTP surface. The host mounts it, resolves the participant
 * from the authenticated session, and owns the shared transport; nothing here
 * creates a second auth path or a second data model.
 */
export function createHomesAccessPassRoutes(options: HomesAccessPassRouteOptions): (request: HomesAccessPassRequest) => Promise<HomesAccessPassResponse> {
  const provider = options.provider ?? unavailableHomesAccessCheckoutProvider;
  return async (request: HomesAccessPassRequest): Promise<HomesAccessPassResponse> => {
    if (!options.enabled) {
      return { status: 503, body: { error: "Homes urgency access is disabled." } };
    }
    const method = request.method.toUpperCase();
    const path = request.path.replace(/\/+$/, "") || "/";
    try {
      if (method === "GET" && (path === "/" || path === "/offers")) {
        const participantId = requireParticipant(request.participantId);
        return { status: 200, body: await homesAccessPassOverview(options.db, { tenantId: options.tenantId, participantId }) };
      }
      if (method === "GET" && path === "/history") {
        const participantId = requireParticipant(request.participantId);
        const checkouts = await listHomesAccessCheckouts(options.db, { tenantId: options.tenantId, participantId });
        return { status: 200, body: { checkouts: checkouts.map((checkout) => homesAccessCheckoutView(checkout)) } };
      }
      if (method === "GET" && path.startsWith("/checkouts/")) {
        const participantId = requireParticipant(request.participantId);
        const checkoutId = path.slice("/checkouts/".length).split("/")[0] ?? "";
        const checkout = await getHomesAccessCheckout(options.db, { tenantId: options.tenantId, participantId, checkoutId });
        if (!checkout) return { status: 404, body: { error: "Checkout was not found." } };
        return { status: 200, body: { checkout: homesAccessCheckoutView(checkout) } };
      }
      if (method === "POST" && path === "/checkouts") {
        const participantId = requireParticipant(request.participantId);
        const offerId = readString(request.body, "offerId");
        if (!offerId) return { status: 400, body: { error: "offerId is required." } };
        const checkout = await startHomesAccessCheckout(options.db, {
          enabled: true,
          tenantId: options.tenantId,
          participantId,
          offerId,
          provider,
          traceId: request.headers?.["x-request-id"] ?? `homes-access-checkout:${participantId}`,
          ...(options.webhookCallbackUrl ? { callbackUrl: options.webhookCallbackUrl } : {}),
        });
        return { status: 201, body: { checkout: homesAccessCheckoutView(checkout, undefined) } };
      }
      if (method === "POST" && /^\/checkouts\/[^/]+\/activate$/.test(path)) {
        const participantId = requireParticipant(request.participantId);
        const checkoutId = path.split("/")[2] ?? "";
        const checkout = await activateHomesAccessCheckout(options.db, {
          enabled: true,
          tenantId: options.tenantId,
          checkoutId,
          participantId,
          traceId: request.headers?.["x-request-id"] ?? `homes-access-activate:${checkoutId}`,
        });
        return { status: 200, body: { checkout: homesAccessCheckoutView(checkout) } };
      }
      if (method === "POST" && path === "/webhook") {
        if (!options.verifier) return { status: 503, body: { error: "No payment provider callback is configured." } };
        const rawBody = typeof request.body === "string" ? request.body : JSON.stringify(request.body ?? {});
        const result = await applyHomesAccessCheckoutWebhook(options.db, {
          enabled: true,
          tenantId: options.tenantId,
          verifier: options.verifier,
          headers: request.headers ?? {},
          rawBody,
        });
        return { status: 200, body: { ok: true, duplicate: result.duplicate, status: result.checkout.status } };
      }
      return { status: 404, body: { error: "Homes access route was not found." } };
    } catch (error) {
      const code = error instanceof Error ? error.message : "Unknown error";
      if (error instanceof HomesAccessWebhookError && (error.code === "invalid_signature" || error.code === "missing_signature")) {
        return { status: 400, body: { error: code }, signatureRejected: true };
      }
      if (code.includes("was not found for this participant") || code.includes("Checkout was not found")) {
        return { status: 404, body: { error: code } };
      }
      if (code.includes("not paid") || code.includes("Confirmed provider payment evidence")) {
        return { status: 409, body: { error: code } };
      }
      if (code.includes("is not available") || code.includes("is disabled")) {
        return { status: 409, body: { error: code } };
      }
      return { status: 400, body: { error: code } };
    }
  };
}

/** Everything the pass screen needs in one read. */
export async function homesAccessPassOverview(db: AppDatabase, input: { tenantId: string; participantId: string; now?: string }): Promise<HomesAccessPassOverview> {
  const now = input.now ?? new Date().toISOString();
  const [offers, snapshot] = await Promise.all([
    listHomesAccessOffers(db, { tenantId: input.tenantId }),
    homesAccessBenefitSnapshot(db, { tenantId: input.tenantId, participantId: input.participantId, now }),
  ]);
  const policy = homesAccessDeliveryPolicy(snapshot);
  const capacity = await homesAccessSearchCapacity(db, { tenantId: input.tenantId, participantId: input.participantId, now });
  const checkouts = await listHomesAccessCheckouts(db, { tenantId: input.tenantId, participantId: input.participantId, limit: 20 });
  // A checkout nobody paid for stops being open once its window closes, even
  // before the sweeper marks it expired. A paid checkout stays open: the money
  // arrived and the pass still has to be activated.
  const open = checkouts.find((checkout) =>
    checkout.status === "paid" || (["pending", "awaiting_payment"].includes(checkout.status) && checkout.expiresAt > now),
  );
  return {
    openCheckout: open ? homesAccessCheckoutView(open, undefined) : null,
    offers: offers.filter((offer) => !offer.benefits.includes("early_access")).map((offer) => ({
      id: offer.id,
      title: offer.title,
      summary: offer.summary,
      productCode: offer.productCode,
      productVersion: offer.productVersion,
      durationHours: offer.durationHours,
      amountMinorUnits: offer.amountMinorUnits,
      currency: offer.currency,
      benefits: homesAccessBenefitPresentations(offer.benefits, homesAccessPolicyForBenefits(offer.benefits)),
    })),
    activePass: snapshot.active
      ? { benefits: homesAccessBenefitPresentations(snapshot.benefits, policy), grants: snapshot.grants, ...(snapshot.expiresAt ? { expiresAt: snapshot.expiresAt } : {}) }
      : null,
    policy,
    capacity: { active: capacity.active, allowed: capacity.allowed, extraActiveSearches: capacity.extraActiveSearches },
  };
}

export function homesAccessCheckoutView(checkout: HomesAccessCheckout, grantExpiresAt?: string): HomesAccessCheckoutView {
  return {
    id: checkout.id,
    status: checkout.status,
    offerId: checkout.offerId,
    offerTitle: checkout.offerTitle,
    durationHours: checkout.durationHours,
    amountMinorUnits: checkout.amountMinorUnits,
    currency: checkout.currency,
    benefits: homesAccessBenefitPresentations(checkout.benefits, homesAccessPolicyForBenefits(checkout.benefits)),
    ...(checkout.provider ? { provider: checkout.provider } : {}),
    ...(checkout.providerCheckoutUrl ? { providerCheckoutUrl: checkout.providerCheckoutUrl } : {}),
    ...(checkout.failureCode ? { failureCode: checkout.failureCode } : {}),
    expiresAt: checkout.expiresAt,
    ...(checkout.paidAt ? { paidAt: checkout.paidAt } : {}),
    ...(checkout.activatedAt ? { activatedAt: checkout.activatedAt } : {}),
    ...(checkout.refundedAt ? { refundedAt: checkout.refundedAt } : {}),
    ...(grantExpiresAt ?? checkout.grantExpiresAt ? { grantExpiresAt: grantExpiresAt ?? checkout.grantExpiresAt } : {}),
    createdAt: checkout.createdAt,
  };
}

/** The OpenAPI paths the host registers. The host owns the document itself. */
export function homesAccessPassOpenApiPaths(): Array<{ method: "get" | "post"; path: string; summary: string }> {
  return [
    { method: "get", path: "/api/homes/access-passes", summary: "List urgency pass offers, the active pass and the current benefit policy." },
    { method: "get", path: "/api/homes/access-passes/history", summary: "List the participant's purchased urgency passes." },
    { method: "get", path: "/api/homes/access-passes/checkouts/{checkoutId}", summary: "Read one checkout and its status." },
    { method: "post", path: "/api/homes/access-passes/checkouts", summary: "Start a checkout for one urgency pass offer." },
    { method: "post", path: "/api/homes/access-passes/checkouts/{checkoutId}/activate", summary: "Activate a paid urgency pass." },
    { method: "post", path: "/api/homes/access-passes/webhook", summary: "Receive a signed payment provider callback." },
  ];
}

function requireParticipant(participantId: string | undefined): string {
  if (!participantId) throw new Error("Homes access requires a signed-in participant.");
  return participantId;
}

function readString(body: unknown, key: string): string | undefined {
  if (!body || typeof body !== "object") return undefined;
  const value = (body as Record<string, unknown>)[key];
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

export { JSON_HEADERS as HOMES_ACCESS_PASS_JSON_HEADERS };
