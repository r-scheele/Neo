import { applicationUrl, apiUrl } from "../shared/env";
import type { PaymentProvider } from "../shared/payments";
import type { HomesMobileFeatureHandler } from "./homes-mobile-router";
import { handleHomesDistanceRewardRequest, type HomesDestinationPlace, type HomesDistanceRewardPrincipal } from "./homes-distance-reward-api";
import { homesRewardEvidenceFromRecords } from "./homes-mover-evidence";
import { createHomesMoverPayoutReadiness } from "./homes-mover-payout-readiness";
import type { HomesWorkplaceScope } from "./homes-workplaces";
import { createHomesWorkplacePlaceSearch } from "./homes-workplace-places";

export const HOMES_REWARD_PAYSTACK_CALLBACK_PATH = "/api/homes/mover-rewards/provider/paystack";

export function homesMobileDistanceRewardHandler(options: {
  /** Private query boundary. Never call the public maps-details places HTTP endpoint. */
  findPlaces?(query: string, scope: HomesWorkplaceScope): Promise<HomesDestinationPlace[]>;
  sandboxPaymentProvider?: PaymentProvider;
} = {}): HomesMobileFeatureHandler {
  const placeSearch = createHomesWorkplacePlaceSearch({ endpoint: process.env.HOMES_WORKPLACE_GEOCODER_URL, attribution: process.env.HOMES_WORKPLACE_GEOCODER_ATTRIBUTION });
  return async (ctx) => {
    if (!/^\/api\/homes\/(?:workplace|mover-rewards)(?:\/|$)/.test(ctx.pathname)) return false;
    const headers = new Headers();
    for (const [name, value] of Object.entries(ctx.req.headers)) if (value !== undefined) headers.set(name, Array.isArray(value) ? value.join(", ") : value);
    const hasBody = !["GET", "HEAD"].includes(ctx.method);
    const rawBody = hasBody ? await ctx.readRawBody?.() : undefined;
    if (hasBody && rawBody === undefined) throw new Error("The canonical raw request reader is required.");
    const request = new Request(ctx.url, { method: ctx.method, headers, ...(hasBody ? { body: rawBody } : {}) });
    let principal: HomesDistanceRewardPrincipal | null = null;
    if (ctx.pathname !== HOMES_REWARD_PAYSTACK_CALLBACK_PATH) {
      const session = await ctx.requireSession();
      const staff = ctx.pathname.startsWith("/api/homes/mover-rewards/staff/") ? await ctx.requireStaffSession() : null;
      principal = { tenantId: session.tenantId, participantId: session.participantId, verified: true,
        transport: ctx.req.headers.authorization?.startsWith("Bearer ") ? "bearer" : "cookie",
        ...(staff ? { staff: { sessionId: staff.sessionId, tenantId: staff.tenantId, routeId: staff.routeId, participantId: staff.participantId, userId: staff.userId, authorizationId: staff.staffAuthorizationId } } : {}) };
    }
    const response = await handleHomesDistanceRewardRequest(request, {
      db: ctx.db, environment: ctx.env.APP_ENV,
      allowedOrigins: [new URL(applicationUrl(ctx.env)).origin, new URL(apiUrl(ctx.env)).origin],
      resolvePrincipal: async () => principal,
      findPlaces: options.findPlaces ?? ((query, scope) => placeSearch(ctx.db, scope, query)), evidence: homesRewardEvidenceFromRecords, payoutEvidence: createHomesMoverPayoutReadiness(ctx.env),
      paymentProvider: options.sandboxPaymentProvider, paymentReturnUrl: `${applicationUrl(ctx.env)}/homes/mover-thank-you`,
    });
    if (!response) return false;
    for (const [name, value] of response.headers) ctx.res.setHeader(name, value);
    ctx.sendJson(response.status, await response.json());
    return true;
  };
}
