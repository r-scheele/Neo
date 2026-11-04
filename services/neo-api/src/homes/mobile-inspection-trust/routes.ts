import type { AppDatabase } from "../../shared/db";
import type { UploadStorage } from "../../shared/uploads";
import { InspectionTrustError, resolveInspectionActor, requireStaff, inspectionNotFound } from "./authorization";
import { listEligibleInspectionAgents, listInspectionAgentSlots, publishInspectionAgentSlots, registerInspectionAgent } from "./agents";
import { disputeInspection, getInspectionReport, listInspectionEvidence, readInspectionEvidencePhoto, rateInspectionAgent, submitInspectionEvidence, submitInspectionReport } from "./evidence";
import { cancelInspectionBooking, confirmInspectionBooking, getInspectionBooking, getInspectionBookingForRequest, getInspectionRequest, listInspectionRequests, listRequestSlots, requestInspection, rescheduleInspectionBooking } from "./requests";
import { evaluateListingRiskSignals, getListingTrustSummary, listOperationsReviewQueue, recordIdentityCheck, reviewListingRiskSignal, reviewListingVerification } from "./trust";
import type { InspectionActor, ResolvedInspectionActor } from "./types";

/**
 * What the shared session layer hands to a feature route.
 *
 * Foundation resolves the participant and the staff role once, then calls the
 * feature. A feature never reads a header, so it cannot be talked into
 * acting as somebody else.
 */
export type InspectionTrustRouteContext = {
  actor: InspectionActor;
  traceId?: string;
  storage?: UploadStorage;
};

export type InspectionTrustRoute = {
  method: "GET" | "POST";
  path: string;
  description: string;
  handler: (request: Request, context: InspectionTrustRouteContext) => Promise<Response>;
};

type RouteDefinition = {
  method: "GET" | "POST";
  path: string;
  description: string;
  handle: (input: {
    db: AppDatabase;
    request: Request;
    actor: ResolvedInspectionActor;
    params: Record<string, string>;
    body: Record<string, unknown>;
    traceId: string;
    storage?: UploadStorage;
  }) => Promise<unknown>;
};

const ROUTES: RouteDefinition[] = [
  {
    method: "POST",
    path: "/api/homes/inspection-trust/requests/:requestId/evidence/photo",
    description: "Uploads a private inspection photo, only from the booked inspector.",
    handle: async ({ db, actor, params, body, traceId, storage }) => {
      if (!storage) throw new InspectionTrustError("media_unavailable", "Inspection photos are unavailable right now.", 503);
      const booking = await getInspectionBooking(db, actor, String(body.bookingId ?? ""));
      if (booking.requestId !== params.requestId) throw inspectionNotFound("That booking does not belong to this request.");
      return { evidence: await submitInspectionEvidence(db, actor, {
        bookingId: booking.id, kind: "photo",
        photo: { base64: String(body.base64 ?? ""), contentType: String(body.contentType ?? "") },
        ...(body.notes ? { notes: String(body.notes) } : {}),
        visibility: "requester", sourceEventId: String(body.sourceEventId ?? traceId), traceId,
      }, storage) };
    },
  },
  {
    method: "GET",
    path: "/api/homes/inspection-trust/requests/:requestId/evidence/:evidenceId/photo",
    description: "An approved photo shared with the inspection viewer.",
    handle: async ({ db, actor, params, storage }) => {
      if (!storage) throw new InspectionTrustError("media_unavailable", "Inspection photos are unavailable right now.", 503);
      return { photo: await readInspectionEvidencePhoto(db, storage, actor, params.requestId!, params.evidenceId!) };
    },
  },
  {
    method: "GET",
    path: "/api/homes/inspection-trust/listings/:listingId/agents",
    description: "The inspection agents that cover a listing, from the agent records.",
    handle: async ({ db, actor, params }) => {
      const agents = await listEligibleInspectionAgents(db, { tenantId: actor.tenantId, listingId: params.listingId! });
      return { agents, supplyAvailable: agents.length > 0 };
    },
  },
  {
    method: "GET",
    path: "/api/homes/inspection-trust/listings/:listingId/trust",
    description: "The trust picture of a listing: verification, inspections, identity and reputation.",
    handle: async ({ db, actor, params }) => {
      const summary = await getListingTrustSummary(db, { tenantId: actor.tenantId, listingId: params.listingId!, includeReview: actor.roles.includes("staff_operations") });
      return { trust: summary };
    },
  },
  {
    method: "GET",
    path: "/api/homes/inspection-trust/requests",
    description: "The inspection requests the caller may see.",
    handle: async ({ db, actor }) => ({ requests: await listInspectionRequests(db, actor) }),
  },
  {
    method: "POST",
    path: "/api/homes/inspection-trust/requests",
    description: "Asks for an inspection of a listing, with or without a chosen agent.",
    handle: async ({ db, actor, body, traceId }) => {
      const request = await requestInspection(db, actor, {
        listingId: String(body.listingId ?? ""),
        ...(body.agentId ? { agentId: String(body.agentId) } : {}),
        scope: String(body.scope ?? ""),
        ...(body.note ? { note: String(body.note) } : {}),
        sourceEventId: String(body.sourceEventId ?? traceId),
        traceId,
      });
      return { request };
    },
  },
  {
    method: "GET",
    path: "/api/homes/inspection-trust/requests/:requestId",
    description: "One inspection request with its quote, booking and slots.",
    handle: async ({ db, actor, params }) => {
      const request = await getInspectionRequest(db, actor, params.requestId!);
      const slots = await listRequestSlots(db, actor, request.id);
      const booking = await getInspectionBookingForRequest(db, actor, request.id);
      return { request, slots, booking: booking ?? null, serverNow: new Date().toISOString(), canSubmitEvidence: !!actor.agentId && actor.agentId === request.agentId };
    },
  },
  {
    method: "GET",
    path: "/api/homes/inspection-trust/requests/:requestId/evidence",
    description: "The evidence of a request, filtered for who is asking.",
    handle: async ({ db, actor, params }) => ({ evidence: await listInspectionEvidence(db, actor, params.requestId!) }),
  },
  {
    method: "GET",
    path: "/api/homes/inspection-trust/requests/:requestId/report",
    description: "The inspection report of a request.",
    handle: async ({ db, actor, params }) => ({ report: (await getInspectionReport(db, actor, params.requestId!)) ?? null }),
  },
  {
    method: "POST",
    path: "/api/homes/inspection-trust/requests/:requestId/confirm",
    description: "Confirms the quoted inspection against the quote the guest read.",
    handle: async ({ db, actor, params, body, traceId }) => {
      const result = await confirmInspectionBooking(db, actor, {
        requestId: params.requestId!,
        slotId: String(body.slotId ?? ""),
        expectedQuoteVersion: Number(body.expectedQuoteVersion ?? 0),
        sourceEventId: String(body.sourceEventId ?? traceId),
        traceId,
      });
      return result;
    },
  },
  {
    method: "POST",
    path: "/api/homes/inspection-trust/requests/:requestId/reschedule",
    description: "Moves a confirmed inspection to another open time.",
    handle: async ({ db, actor, params, body, traceId }) => {
      const bookingId = String(body.bookingId ?? "");
      const booking = await getInspectionBooking(db, actor, bookingId);
      if (booking.requestId !== params.requestId) throw inspectionNotFound("That booking does not belong to this request.");
      const result = await rescheduleInspectionBooking(db, actor, {
        bookingId: booking.id,
        slotId: String(body.slotId ?? ""),
        sourceEventId: String(body.sourceEventId ?? traceId),
        traceId,
      });
      return { booking: result };
    },
  },
  {
    method: "POST",
    path: "/api/homes/inspection-trust/requests/:requestId/cancel",
    description: "Cancels a confirmed inspection and records the fee the quote allows.",
    handle: async ({ db, actor, params, body, traceId }) => {
      const bookingId = String(body.bookingId ?? "");
      const booking = await getInspectionBooking(db, actor, bookingId);
      if (booking.requestId !== params.requestId) throw inspectionNotFound("That booking does not belong to this request.");
      const result = await cancelInspectionBooking(db, actor, {
        bookingId: booking.id,
        expectedCancellationFeeMinorUnits: body.expectedCancellationFeeMinorUnits as number,
        ...(body.reason ? { reason: String(body.reason) } : {}),
        sourceEventId: String(body.sourceEventId ?? traceId),
        traceId,
      });
      return { booking: result };
    },
  },
  {
    method: "POST",
    path: "/api/homes/inspection-trust/requests/:requestId/dispute",
    description: "Raises a dispute about a finished inspection.",
    handle: async ({ db, actor, params, body, traceId }) => {
      const bookingId = String(body.bookingId ?? "");
      const booking = await getInspectionBooking(db, actor, bookingId);
      if (booking.requestId !== params.requestId) throw inspectionNotFound("That booking does not belong to this request.");
      return await disputeInspection(db, actor, {
        bookingId: booking.id,
        reason: String(body.reason ?? ""),
        ...(body.details ? { details: String(body.details) } : {}),
        sourceEventId: String(body.sourceEventId ?? traceId),
        traceId,
      });
    },
  },
  {
    method: "POST",
    path: "/api/homes/inspection-trust/requests/:requestId/rate",
    description: "Rates the inspection agent after a finished inspection.",
    handle: async ({ db, actor, params, body, traceId }) => {
      const bookingId = String(body.bookingId ?? "");
      const booking = await getInspectionBooking(db, actor, bookingId);
      if (booking.requestId !== params.requestId) throw inspectionNotFound("That booking does not belong to this request.");
      await rateInspectionAgent(db, actor, {
        bookingId: booking.id,
        rating: Number(body.rating ?? 0),
        ...(body.comment ? { comment: String(body.comment) } : {}),
        sourceEventId: String(body.sourceEventId ?? traceId),
      });
      return { rated: true };
    },
  },
  {
    method: "POST",
    path: "/api/homes/inspection-trust/requests/:requestId/evidence",
    description: "Adds inspection evidence. Only the booked agent may add it.",
    handle: async ({ db, actor, params, body, traceId }) => {
      const bookingId = String(body.bookingId ?? "");
      const booking = await getInspectionBooking(db, actor, bookingId);
      if (booking.requestId !== params.requestId) throw inspectionNotFound("That booking does not belong to this request.");
      const evidence = await submitInspectionEvidence(db, actor, {
        bookingId: booking.id,
        kind: String(body.kind ?? "note") as "photo" | "checklist" | "note",
        ...(body.listingMediaId ? { listingMediaId: String(body.listingMediaId) } : {}),
        ...(body.checklist ? { checklist: body.checklist as Record<string, unknown> } : {}),
        ...(body.notes ? { notes: String(body.notes) } : {}),
        ...(body.visibility ? { visibility: String(body.visibility) as "requester" | "staff_operations" | "public" } : {}),
        sourceEventId: String(body.sourceEventId ?? traceId),
        traceId,
      });
      return { evidence };
    },
  },
  {
    method: "POST",
    path: "/api/homes/inspection-trust/requests/:requestId/report",
    description: "Publishes the inspection report. The listing still needs a staff verification decision.",
    handle: async ({ db, actor, params, body, traceId }) => {
      const bookingId = String(body.bookingId ?? "");
      const booking = await getInspectionBooking(db, actor, bookingId);
      if (booking.requestId !== params.requestId) throw inspectionNotFound("That booking does not belong to this request.");
      const report = await submitInspectionReport(db, actor, {
        bookingId: booking.id,
        summary: String(body.summary ?? ""),
        findings: String(body.findings ?? ""),
        checklist: (body.checklist ?? {}) as Record<string, unknown>,
        sourceEventId: String(body.sourceEventId ?? traceId),
        traceId,
      });
      return { report };
    },
  },
  {
    method: "GET",
    path: "/api/homes/inspection-trust/operations/queue",
    description: "The staff review queue for verifications, signals, identity checks and disputes.",
    handle: async ({ db, actor }) => listOperationsReviewQueue(db, actor),
  },
  {
    method: "POST",
    path: "/api/homes/inspection-trust/operations/verifications/:reviewId",
    description: "Staff decide a verification review: verified, rejected or revoked.",
    handle: async ({ db, actor, params, body, traceId }) => {
      const review = await reviewListingVerification(db, actor, {
        reviewId: params.reviewId!,
        decision: String(body.decision ?? "") as "verified" | "rejected" | "revoked",
        ...(body.note ? { note: String(body.note) } : {}),
        ...(body.validUntil ? { validUntil: String(body.validUntil) } : {}),
        sourceEventId: String(body.sourceEventId ?? traceId),
      });
      return { review };
    },
  },
  {
    method: "POST",
    path: "/api/homes/inspection-trust/operations/signals/evaluate",
    description: "Looks for listing signals that need a human to review.",
    handle: async ({ db, actor, body }) => {
      requireStaff(actor);
      return { signals: await evaluateListingRiskSignals(db, { tenantId: actor.tenantId, listingId: String(body.listingId ?? "") }) };
    },
  },
  {
    method: "POST",
    path: "/api/homes/inspection-trust/operations/signals/:signalId",
    description: "Staff record what they decided about a listing signal.",
    handle: async ({ db, actor, params, body, traceId }) => {
      const signal = await reviewListingRiskSignal(db, actor, {
        signalId: params.signalId!,
        decision: String(body.decision ?? "") as "in_review" | "dismissed" | "confirmed",
        ...(body.note ? { note: String(body.note) } : {}),
        sourceEventId: String(body.sourceEventId ?? traceId),
      });
      return { signal };
    },
  },
  {
    method: "POST",
    path: "/api/homes/inspection-trust/operations/identity-checks",
    description: "Records an identity check. Only the method and a staff reference are stored.",
    handle: async ({ db, actor, body, traceId }) => {
      const check = await recordIdentityCheck(db, actor, {
        participantId: String(body.participantId ?? ""),
        level: String(body.level ?? "phone_linked") as "phone_linked" | "document_reviewed",
        method: String(body.method ?? ""),
        evidenceReference: String(body.evidenceReference ?? ""),
        status: String(body.status ?? "pending") as "pending" | "verified" | "rejected" | "expired" | "revoked",
        ...(typeof body.expectedVersion === "number" ? { expectedVersion: body.expectedVersion } : {}),
        ...(body.expiresAt ? { expiresAt: String(body.expiresAt) } : {}),
        ...(body.note ? { note: String(body.note) } : {}),
        sourceEventId: String(body.sourceEventId ?? traceId),
      });
      return { identityCheck: check };
    },
  },
  {
    method: "POST",
    path: "/api/homes/inspection-trust/operations/agents",
    description: "Registers an inspection agent from an authoritative record.",
    handle: async ({ db, actor, body }) => {
      const agent = await registerInspectionAgent(db, actor, {
        participantId: String(body.participantId ?? ""),
        displayName: String(body.displayName ?? ""),
        city: String(body.city ?? ""),
        serviceArea: String(body.serviceArea ?? ""),
        services: (body.services ?? []) as never,
        ...(body.languages ? { languages: (body.languages as string[]) } : {}),
        inspectionFeeMinorUnits: Number(body.inspectionFeeMinorUnits ?? 0),
        ...(body.feeCadence ? { feeCadence: String(body.feeCadence) as "per_inspection" | "per_visit" } : {}),
        cancellationWindowHours: Number(body.cancellationWindowHours ?? 0),
        ...(body.cancellationFeeMinorUnits !== undefined ? { cancellationFeeMinorUnits: Number(body.cancellationFeeMinorUnits) } : {}),
        scopeSummary: String(body.scopeSummary ?? ""),
        approvalReference: String(body.approvalReference ?? ""),
        approvedAt: String(body.approvedAt ?? ""),
        approvalExpiresAt: String(body.approvalExpiresAt ?? ""),
        ...(body.status ? { status: String(body.status) as "active" | "paused" } : {}),
      });
      return { agent };
    },
  },
  {
    method: "POST",
    path: "/api/homes/inspection-trust/operations/agents/:agentId/slots",
    description: "Publishes the times an inspection agent is open.",
    handle: async ({ db, actor, params, body }) => {
      const slots = await publishInspectionAgentSlots(db, actor, {
        agentId: params.agentId!,
        slots: (body.slots ?? []) as { startsAt: string; endsAt: string }[],
      });
      return { slots };
    },
  },
  {
    method: "GET",
    path: "/api/homes/inspection-trust/agents/:agentId/slots",
    description: "The open times of an inspection agent.",
    handle: async ({ db, actor, params }) => ({ slots: await listInspectionAgentSlots(db, { tenantId: actor.tenantId, agentId: params.agentId! }) }),
  },
];

function toMatcher(path: string): { regex: RegExp; names: string[] } {
  const names: string[] = [];
  const pattern = path
    .split("/")
    .map((segment) => {
      if (!segment.startsWith(":")) return segment.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      names.push(segment.slice(1));
      return "([^/]+)";
    })
    .join("/");
  return { regex: new RegExp(`^${pattern}$`), names };
}

const MATCHERS = ROUTES.map((route) => ({ ...route, ...toMatcher(route.path) }));

/** The route list, so foundation can register the paths it needs. */
export const INSPECTION_TRUST_ROUTE_MANIFEST = Object.freeze(
  ROUTES.map((route) => ({ method: route.method, path: route.path, description: route.description })),
);

export function inspectionTrustRoutes(db: AppDatabase): InspectionTrustRoute[] {
  return MATCHERS.map((route) => ({
    method: route.method,
    path: route.path,
    description: route.description,
    handler: async (request: Request, context: InspectionTrustRouteContext) => {
      const url = new URL(request.url);
      const match = MATCHERS.find((candidate) => candidate.method === request.method && candidate.regex.test(url.pathname));
      if (!match) return new Response("Not found", { status: 404 });
      const values = match.regex.exec(url.pathname) ?? [];
      const params: Record<string, string> = {};
      match.names.forEach((name, index) => { params[name] = decodeURIComponent(values[index + 1] ?? ""); });
      return await runRoute(route, { request, context, params, db });
    },
  }));
}

/**
 * Runs an inspection trust route.
 *
 * Returns nothing when the path belongs to another feature, so foundation can
 * call this inside its own router without a try catch.
 */
export async function handleInspectionTrustRequest(
  db: AppDatabase,
  request: Request,
  context: InspectionTrustRouteContext,
): Promise<Response | undefined> {
  const url = new URL(request.url);
  const match = MATCHERS.find((candidate) => candidate.method === request.method && candidate.regex.test(url.pathname));
  if (!match) return undefined;
  const values = match.regex.exec(url.pathname) ?? [];
  const params: Record<string, string> = {};
  match.names.forEach((name, index) => { params[name] = decodeURIComponent(values[index + 1] ?? ""); });
  return await runRoute(match, { request, context, params, db });
}

async function runRoute(
  route: RouteDefinition,
  input: { request: Request; context: InspectionTrustRouteContext; params: Record<string, string>; db?: AppDatabase },
): Promise<Response> {
  const db = input.db;
  if (!db) return new Response("Not found", { status: 404 });
  try {
    const actor = await resolveInspectionActor(db, input.context.actor);
    const body = input.request.method === "POST" ? await readJsonBody(input.request) : {};
    const traceId = input.context.traceId ?? `homes-inspection-trust:${Date.now()}`;
    const result = await route.handle({ db, request: input.request, actor, params: input.params, body, traceId, storage: input.context.storage });
    return Response.json(result ?? {}, { headers: { "Cache-Control": "no-store" } });
  } catch (error) {
    if (error instanceof InspectionTrustError) {
      return Response.json({ error: error.code, message: error.message }, { status: error.status });
    }
    return Response.json({ error: "unexpected_error", message: "Homes could not complete this request." }, { status: 500 });
  }
}

async function readJsonBody(request: Request): Promise<Record<string, unknown>> {
  try {
    const parsed = (await request.json()) as unknown;
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}
