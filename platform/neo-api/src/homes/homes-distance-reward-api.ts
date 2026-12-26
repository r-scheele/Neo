import type { AppEnv } from "../shared/env";
import type { AppDatabase } from "../shared/db";
import type { PaymentProvider } from "../shared/payments";
import { homesWorkplace, homesWorkplaceComparisons, saveHomesWorkplace, type HomesWorkplacePoint, type HomesWorkplaceScope } from "./homes-workplaces";
import {
  acceptHomesRewardDisclosure, confirmHomesRewardHandover, declareHomesListingRelationship,
  homesListingRelationships, homesRewardDisclosureForDisplay, homesRewardHandoverReview, prepareHomesRewardDisclosure, reviewHomesMoverDeclaration,
  type HomesRewardEvidenceReader, type HomesRewardStaffScope,
  HOMES_MOVER_DECLARATION,
  reportHomesRewardProblem,
  activeHomesSandboxPolicyVersion, homesMoverOfferAvailable,
} from "./homes-mover-rewards";
import { homesMoverDeclarationsQueue, homesMoverListingEligibility, homesMoverThankYouStatus, homesRewardLedgerForOperations, homesRewardOperationsQueue } from "./homes-mover-status";
import { homesRewardEligibleNetBalance, initializeHomesRewardPayment, receiveHomesRewardPayment, type HomesRewardPayoutEvidenceReader } from "./homes-mover-payments";

export type HomesDistanceRewardPrincipal = HomesWorkplaceScope & {
  verified: true;
  transport: "bearer" | "cookie";
  staff?: HomesRewardStaffScope;
};
export type HomesDestinationPlace = { id: string; label: string; point: HomesWorkplacePoint; attribution: string };
export type HomesDistanceRewardDependencies = {
  db: AppDatabase;
  environment: AppEnv;
  /** Adapter to the accepted canonical session resolver, with no request-body identity. */
  resolvePrincipal(request: Request): Promise<HomesDistanceRewardPrincipal | null>;
  allowedOrigins: readonly string[];
  findPlaces(query: string, scope: HomesWorkplaceScope): Promise<HomesDestinationPlace[]>;
  evidence: HomesRewardEvidenceReader;
  payoutEvidence?: HomesRewardPayoutEvidenceReader;
  paymentProvider?: PaymentProvider;
  paymentReturnUrl: string;
};

/** Mount only after the audit thread's canonical mobile API has merged. */
export async function handleHomesDistanceRewardRequest(request: Request, deps: HomesDistanceRewardDependencies): Promise<Response | undefined> {
  const url = new URL(request.url);
  if (!/^\/api\/homes\/(?:workplace|mover-rewards)(?:\/|$)/.test(url.pathname)) return undefined;
  const path = url.pathname;
  const method = request.method.toUpperCase();
  const mutation = !["GET", "HEAD"].includes(method);
  try {
    if (path === "/api/homes/mover-rewards/provider/paystack" && method === "POST") {
      if (!deps.paymentProvider) return json(503, { error: "sandbox_unavailable", message: "Sandbox payments are not configured." });
      const rawBody = await boundedBody(request);
      const result = await receiveHomesRewardPayment(deps.db, { environment: deps.environment, provider: deps.paymentProvider,
        rawBody, signature: request.headers.get("x-paystack-signature") ?? undefined, evidence: deps.evidence });
      return json(200, result);
    }
    const principal = await deps.resolvePrincipal(request);
    if (!principal?.verified) return json(401, { error: "verification_required", message: "Verify your WhatsApp account to manage a private workplace or thank-you." });
    if (mutation) {
      const origin = request.headers.get("origin");
      if ((origin && !deps.allowedOrigins.includes(origin)) || (principal.transport === "cookie" && !origin)) return json(403, { error: "origin_refused", message: "Open Neo again before saving this change." });
    }
    const scope = { tenantId: principal.tenantId, participantId: principal.participantId };
    const body = mutation ? objectBody(await boundedBody(request)) : {};
    if (path === "/api/homes/workplace") {
      if (method === "GET") return json(200, { workplace: await homesWorkplace(deps.db, scope) });
      if (["PUT", "DELETE"].includes(method)) {
        const workplace = method === "DELETE" ? null : {
          label: text(body, "label", 120),
          source: choice(body, "source", ["place_search", "manual", "device"] as const),
          ...(body.point === undefined ? {} : { point: coordinate(body.point) }),
        };
        return json(200, { workplace: await saveHomesWorkplace(deps.db, { ...scope, expectedVersion: integer(body, "expectedVersion"), sourceEventId: text(body, "sourceEventId", 160), workplace }) });
      }
    }
    if (path === "/api/homes/workplace/places" && method === "GET") {
      const query = url.searchParams.get("q")?.trim() ?? "";
      if (query.length < 2 || query.length > 160) return json(400, { error: "query_required", message: "Enter a place, area or landmark between 2 and 160 characters." });
      const places = await deps.findPlaces(query, scope);
      return json(200, { places: places.slice(0, 20).map((place) => ({ id: place.id, label: place.label, point: coordinate(place.point), attribution: place.attribution })) });
    }
    if (path === "/api/homes/workplace/comparisons" && method === "GET") {
      return json(200, { comparisons: await homesWorkplaceComparisons(deps.db, { ...scope,
        matchId: url.searchParams.get("matchId") ?? undefined, sort: url.searchParams.get("sort") === "distance" ? "distance" : "default" }) });
    }
    if (path === "/api/homes/mover-rewards/relationships" && method === "GET") return json(200, { relationships: await homesListingRelationships(deps.db), occupancyDeclaration: HOMES_MOVER_DECLARATION });
    if (path === "/api/homes/mover-rewards/offer" && method === "GET") return json(200, { available: await homesMoverOfferAvailable(deps.db,{...scope,matchId:queryId(url,"matchId"),environment:deps.environment}) });
    if (path === "/api/homes/mover-rewards" && method === "GET") {
      const rows = await deps.db.query<{ id: string; listing_id: string; match_id: string; disclosure_json: string }>(
        "SELECT id,listing_id,match_id,disclosure_json FROM homes_mover_rewards WHERE tenant_id=$1 AND (seeker_participant_id=$2 OR mover_participant_id=$2) ORDER BY updated_at DESC,id LIMIT 50", [scope.tenantId, scope.participantId]);
      return json(200, { rewards: rows.map(({ disclosure_json, ...row }) => ({ ...row, publicApartmentLabel: homesRewardDisclosureForDisplay(disclosure_json).publicApartmentLabel })) });
    }
    if (path === "/api/homes/mover-rewards/declaration" && method === "POST") {
      await declareHomesListingRelationship(deps.db, { ...scope, listingId: text(body, "listingId"), expectedVersion: integer(body, "expectedVersion"),
        relationshipCode: text(body, "relationshipCode"), declaration: optionalText(body, "declaration", 160), sourceEventId: text(body, "sourceEventId", 160) });
      return json(200, { saved: true });
    }
    if (path === "/api/homes/mover-rewards/eligibility" && method === "GET") {
      return json(200, await homesMoverListingEligibility(deps.db, { ...scope, listingId: queryId(url, "listingId") }));
    }
    if (path === "/api/homes/mover-rewards/reviews" && method === "POST") {
      const policyVersion = await activeHomesSandboxPolicyVersion(deps.db,scope.tenantId);
      if (!policyVersion) return json(409, { error: "policy_unavailable", message: "No sandbox thank-you policy is active. Production payments are disabled." });
      return json(200, await prepareHomesRewardDisclosure(deps.db, { ...scope, matchId: text(body, "matchId"), policyVersion,
        sourceEventId: text(body, "sourceEventId", 160), environment: deps.environment }));
    }
    if (path === "/api/homes/mover-rewards/accept" && method === "POST") {
      if (body.accepted !== true) throw new Error("Explicit acceptance is required.");
      await acceptHomesRewardDisclosure(deps.db, { ...scope, rewardId: text(body, "rewardId"), digest: text(body, "digest"), accepted: true, sourceEventId: text(body, "sourceEventId", 160) });
      return json(200, { accepted: true });
    }
    if (path === "/api/homes/mover-rewards/handover" && method === "GET") {
      return json(200, await homesRewardHandoverReview(deps.db, { ...scope, rewardId: queryId(url, "rewardId"), evidence: deps.evidence }));
    }
    if (path === "/api/homes/mover-rewards/handover/confirm" && method === "POST") {
      if (body.confirmed !== true) throw new Error("Confirm the completed handover explicitly.");
      await confirmHomesRewardHandover(deps.db, { ...scope, rewardId: text(body, "rewardId"), handoverDigest: text(body, "handoverDigest"), confirmed: true,
        sourceEventId: text(body, "sourceEventId", 160), evidence: deps.evidence });
      return json(200, { confirmed: true });
    }
    if (path === "/api/homes/mover-rewards/payment" && method === "POST") {
      if (!deps.paymentProvider) return json(503, { error: "sandbox_unavailable", message: "Sandbox payments are not configured." });
      return json(200, await initializeHomesRewardPayment(deps.db, { ...scope, rewardId: text(body, "rewardId"), acceptedDigest: text(body, "digest"),
        environment: deps.environment, provider: deps.paymentProvider, evidence: deps.evidence, callbackUrl: deps.paymentReturnUrl }));
    }
    if (path === "/api/homes/mover-rewards/status" && method === "GET") {
      return json(200, await homesMoverThankYouStatus(deps.db, { ...scope, rewardId: queryId(url, "rewardId"), evidence: deps.evidence }));
    }
    if (path === "/api/homes/mover-rewards/problem" && method === "POST") {
      if (body.confirmed !== true) throw new Error("Confirm the handover review request explicitly.");
      await reportHomesRewardProblem(deps.db, { ...scope, rewardId: text(body, "rewardId"), disclosureDigest: text(body, "digest"), confirmed: true,
        sourceEventId: text(body, "sourceEventId", 160), cancelBeforeHandover: body.cancelBeforeHandover === true });
      return json(200, { reported: true });
    }
    if (path === "/api/homes/mover-rewards/balance" && method === "GET") {
      return json(200, await homesRewardEligibleNetBalance(deps.db, { ...scope, rewardId: queryId(url, "rewardId"), evidence: deps.evidence, payoutEvidence: deps.payoutEvidence }));
    }
    if (path === "/api/homes/mover-rewards/staff/queue" && method === "GET" && principal.staff) {
      return json(200, { items: await homesRewardOperationsQueue(deps.db, { tenantId: scope.tenantId, staff: principal.staff }) });
    }
    if (path === "/api/homes/mover-rewards/staff/declarations" && method === "GET" && principal.staff) {
      return json(200, { declarations: await homesMoverDeclarationsQueue(deps.db, { tenantId: scope.tenantId, staff: principal.staff }) });
    }
    if (path === "/api/homes/mover-rewards/staff/ledger" && method === "GET" && principal.staff) {
      return json(200, await homesRewardLedgerForOperations(deps.db, { tenantId: scope.tenantId, staff: principal.staff, rewardId: queryId(url, "rewardId") }));
    }
    if (path === "/api/homes/mover-rewards/staff/declaration" && method === "POST" && principal.staff) {
      await reviewHomesMoverDeclaration(deps.db, { tenantId: scope.tenantId, listingId: text(body, "listingId"), matchId: text(body, "matchId"), staff: principal.staff,
        decision: choice(body, "decision", ["verify", "reject", "revoke"] as const), currentOccupancyConfirmed: body.currentOccupancyConfirmed === true,
        sourceEventId: text(body, "sourceEventId", 160), evidence: deps.evidence });
      return json(200, { reviewed: true });
    }
    return json(404, { error: "unavailable", message: "This thank-you action is unavailable for your account." });
  } catch (error) {
    if (path.endsWith("/provider/paystack")) return json(400, { error: "callback_refused", message: "The signed payment event could not be accepted." });
    // SQL, provider payloads and internal fraud details never become user-facing errors.
    if (error && typeof error === "object" && "code" in error) return json(409, { error: "review_required", message: "This action needs review. Refresh Neo or contact support." });
    return json(error instanceof HomesInputError ? 400 : 409, { error: "action_refused",
      message: error instanceof HomesInputError ? error.message : "This action could not be completed. Refresh and review it, or contact support." });
  }
}

function json(status: number, body: unknown): Response {
  return Response.json(body, { status, headers: { "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" } });
}
class HomesInputError extends Error {}
async function boundedBody(request: Request): Promise<string> {
  if (Number(request.headers.get("content-length") ?? 0) > 65_536) throw new Error("This request is too large.");
  const reader = request.body?.getReader();
  if (!reader) return "{}";
  const chunks: Uint8Array[] = [];
  let length = 0;
  for (;;) {
    const part = await reader.read();
    if (part.done) break;
    length += part.value.length;
    if (length > 65_536) { await reader.cancel(); throw new Error("This request is too large."); }
    chunks.push(part.value);
  }
  return Buffer.concat(chunks).toString("utf8");
}
function objectBody(raw: string): Record<string, unknown> {
  let value: unknown;
  try { value = JSON.parse(raw); } catch { throw new Error("Send a valid request."); }
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Send a valid request.");
  return value as Record<string, unknown>;
}
function text(body: Record<string, unknown>, key: string, maximum = 160): string {
  const value = body[key];
  if (typeof value !== "string" || !value.trim() || value.length > maximum || /[\u0000-\u001f\u007f]/.test(value)) throw new HomesInputError("Complete the required fields and try again.");
  return value.trim();
}
function optionalText(body: Record<string, unknown>, key: string, maximum: number): string | undefined { return body[key] === undefined ? undefined : text(body, key, maximum); }
function integer(body: Record<string, unknown>, key: string): number {
  const value = body[key];
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) throw new HomesInputError("Refresh this screen before saving.");
  return value;
}
function choice<T extends string>(body: Record<string, unknown>, key: string, allowed: readonly T[]): T {
  const value = text(body, key);
  if (!allowed.includes(value as T)) throw new HomesInputError("Choose one of the available options.");
  return value as T;
}
function coordinate(value: unknown): HomesWorkplacePoint {
  if (!value || typeof value !== "object") throw new Error("Choose a valid location.");
  const point = value as Partial<HomesWorkplacePoint>;
  if (typeof point.latitude !== "number" || typeof point.longitude !== "number" || !Number.isFinite(point.latitude) || !Number.isFinite(point.longitude)
    || Math.abs(point.latitude) > 90 || Math.abs(point.longitude) > 180) throw new Error("Choose a valid location.");
  return { latitude: point.latitude, longitude: point.longitude };
}
function queryId(url: URL, name: string): string { return text({ [name]: url.searchParams.get(name) }, name); }
