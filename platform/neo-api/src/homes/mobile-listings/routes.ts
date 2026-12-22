import type { IncomingMessage } from "node:http";

import type { UploadStorage } from "../../shared/uploads";
import { HOMES_MOBILE_DEFAULT_TENANT_ID } from "../homes-mobile-auth";
import { publicHomesAreaLabel } from "../homes-listings";
import { formatNaira } from "../homes-costs";
import { extractHomesFollowUpDemandCriteria, homesLocalValueClarification } from "../homes-language";
import { findHomesRequestedListings } from "../homes-matching";
import { homesListingDraftReviewCard, homesListingMissingFieldsCard } from "./cards";
import {
  addHomesMobileListingMedia,
  HOMES_MOBILE_MAX_UPLOAD_BYTES,
  cancelHomesMobileListingReview,
  confirmHomesMobileListingNoFees,
  getHomesMobileListingDraft,
  getHomesMobilePublishedListing,
  listHomesMobileListings,
  publishHomesMobileListing,
  removeHomesMobileListingFee,
  removeHomesMobileListingMedia,
  replaceHomesMobileListingFee,
  setHomesMobileListingLocation,
  setHomesMobileListingRole,
  stageHomesMobileListingReview,
  startHomesMobileListingDraft,
  updateHomesMobileListingDetails,
  withdrawHomesMobileListing,
} from "./service";
import { mapHomesListingsError } from "./errors";
import {
  HomesListingsError,
  type HomesListerRole,
  type HomesMobileListingOwnerView,
  type HomesMobileListingsRouteContext,
  type HomesMobileListingsRouteHandler,
} from "./types";

export const HOMES_LISTINGS_ROUTE_PREFIX = "/api/homes/listings";

export type HomesListingsRouteDependencies = {
  /** Private media storage. Draft media must never be served from a public bucket. */
  storage: UploadStorage;
  onPublished?: (input: { db: HomesMobileListingsRouteContext["db"]; tenantId: string; listingId: string; routeId?: string | null }) => Promise<void>;
};

function browseBudget(text: string, confirmation: string, answer: string, now: string) {
  const original = extractHomesFollowUpDemandCriteria(text, now);
  let budget = original;
  const respond = (reply: string) => {
    const { unresolvedBudgetMinorUnits, unconfirmedBudgetPeriod } = budget.criteria;
    if (!reply || !unresolvedBudgetMinorUnits) return;
    const next = extractHomesFollowUpDemandCriteria(reply, now, {
      allowBareBudget: true,
      pendingBudget: { minorUnits: unresolvedBudgetMinorUnits, unconfirmedPeriod: unconfirmedBudgetPeriod },
    });
    const { maxRentMinorUnits, maxRentPeriod, maxUpfrontMinorUnits } = next.criteria;
    const resolved = maxRentMinorUnits || maxUpfrontMinorUnits || next.criteria.unresolvedBudgetMinorUnits === null;
    if (resolved || next.budgetQuestion) {
      const newPending = next.criteria.unresolvedBudgetMinorUnits;
      budget = {
        ...next,
        criteria: {
          unresolvedBudgetMinorUnits: resolved ? undefined : newPending ?? unresolvedBudgetMinorUnits,
          unconfirmedBudgetPeriod: resolved ? undefined : newPending === undefined ? unconfirmedBudgetPeriod : next.criteria.unconfirmedBudgetPeriod,
          maxRentMinorUnits,
          maxRentPeriod,
          maxUpfrontMinorUnits,
        },
      };
    }
  };
  if (original.criteria.unconfirmedBudgetPeriod) respond(confirmation);
  if (!budget.criteria.unconfirmedBudgetPeriod) respond(answer);
  const { unresolvedBudgetMinorUnits, unconfirmedBudgetPeriod, maxRentMinorUnits, maxRentPeriod, maxUpfrontMinorUnits } = budget.criteria;
  const budgetStep = unresolvedBudgetMinorUnits ? (unconfirmedBudgetPeriod ? "confirm" : "meaning") : undefined;
  const confirmedBudget = budget !== original && (maxRentMinorUnits || maxUpfrontMinorUnits)
    ? [maxRentMinorUnits && `rent ${formatNaira(maxRentMinorUnits)} ${maxRentPeriod === "monthly" ? "monthly" : "yearly"}`,
      maxUpfrontMinorUnits && `Total package ${formatNaira(maxUpfrontMinorUnits)}`].filter(Boolean).join(", ")
    : undefined;
  return {
    original,
    criteria: { ...original.criteria, maxRentMinorUnits: maxRentMinorUnits ?? original.criteria.maxRentMinorUnits,
      maxRentPeriod: maxRentPeriod ?? original.criteria.maxRentPeriod, maxUpfrontMinorUnits: maxUpfrontMinorUnits ?? original.criteria.maxUpfrontMinorUnits,
      unresolvedBudgetMinorUnits: undefined },
    clarification: budget.budgetQuestion ?? homesLocalValueClarification({ ...original, budgetQuestion: undefined }),
    budgetStep,
    confirmedBudget,
  };
}

export function createHomesListingsRouteHandler(
  dependencies: HomesListingsRouteDependencies,
): HomesMobileListingsRouteHandler {
  return async function homesListingsRouteHandler(ctx: HomesMobileListingsRouteContext): Promise<boolean> {
    const pathname = ctx.url.pathname.replace(/\/+$/, "") || "/";
    if (pathname !== HOMES_LISTINGS_ROUTE_PREFIX && !pathname.startsWith(`${HOMES_LISTINGS_ROUTE_PREFIX}/`)) return false;
    try {
      if (ctx.method.toUpperCase() === "GET" && pathname === `${HOMES_LISTINGS_ROUTE_PREFIX}/browse`) {
        const session = await ctx.requireSession().catch(() => undefined);
        const tenantId = session?.tenantId ?? HOMES_MOBILE_DEFAULT_TENANT_ID;
        const text = ctx.url.searchParams.get("text") ?? "";
        if (text.length > 600) throw new HomesListingsError("invalid_request", "Keep your search under 600 characters.", 400);
        const confirmation = ctx.url.searchParams.get("budgetConfirmation") ?? "";
        const answer = ctx.url.searchParams.get("budgetAnswer") ?? "";
        if (confirmation.length > 600 || answer.length > 600) throw new HomesListingsError("invalid_request", "Keep your budget reply under 600 characters.", 400);
        const browse = browseBudget(text, confirmation, answer, new Date().toISOString());
        const clarification = /^\W*(?:yes|no)\W*$/i.test(text) ? "Describe the whole search, for example: 2 bedroom in Yaba, budget ₦2m a year."
          : browse.clarification;
        if (clarification && !browse.budgetStep) {
          ctx.sendJson(200, { listings: [], clarification });
          return true;
        }
        if (text.trim() && Object.keys(browse.original.criteria).length === 0) {
          const area = publicHomesAreaLabel(text.trim());
          if (!area) throw new HomesListingsError("invalid_request", "Search by neighbourhood, not an exact private address.", 400);
          browse.criteria.areaLabel = area;
        }
        const sort = ctx.url.searchParams.get("sort") === "rent_asc" ? "rent_asc" : "newest";
        const ids = await findHomesRequestedListings(ctx.db, { tenantId, criteria: browse.criteria, sort });
        const listings = [];
        for (const listingId of ids) {
          const listing = await getHomesMobilePublishedListing(ctx.db, { tenantId, listingId });
          if (listing) listings.push({ ...listing, media: [] });
        }
        ctx.sendJson(200, { listings, clarification, budgetStep: browse.budgetStep, confirmedBudget: browse.confirmedBudget });
        return true;
      }
      const session = await requireListingsSession(ctx);
      const segments = pathname.slice(HOMES_LISTINGS_ROUTE_PREFIX.length).split("/").filter(Boolean);
      await route(ctx, dependencies, session, segments);
      return true;
    } catch (error) {
      const failure = mapHomesListingsError(error);
      ctx.sendJson(failure.status, { error: failure.code, message: failure.message });
      return true;
    }
  };
}

/**
 * The shared session resolver owns authentication. A refused session is a lane
 * `not_authenticated` failure, never a silent anonymous request.
 */
async function requireListingsSession(ctx: HomesMobileListingsRouteContext) {
  try {
    return await ctx.requireSession();
  } catch {
    throw new HomesListingsError("not_authenticated", "Sign in to manage your Homes listings.", 401);
  }
}

async function route(
  ctx: HomesMobileListingsRouteContext,
  dependencies: HomesListingsRouteDependencies,
  session: Awaited<ReturnType<HomesMobileListingsRouteContext["requireSession"]>>,
  segments: string[],
): Promise<void> {
  const method = ctx.method.toUpperCase();

  if (segments.length === 0) {
    if (method === "GET") {
      const listings = await listHomesMobileListings(ctx.db, session);
      ctx.sendJson(200, { listings });
      return;
    }
    throw new HomesListingsError("invalid_request", "That listing route is not available.", 405);
  }

  if (segments[0] === "draft") {
    await draftRoute(ctx, dependencies, session, segments.slice(1));
    return;
  }

  const listingId = segments[0];
  if (!listingId) throw new HomesListingsError("invalid_request", "A listing reference is required.", 400);

  if (segments.length === 1 && method === "GET") {
    const draft = await requireDraft(ctx.db, session, listingId);
    ctx.sendJson(200, { draft });
    return;
  }

  if (segments.length === 2 && segments[1] === "review" && method === "POST") {
    const body = await ctx.readJsonBody<{ expectedVersion?: number }>();
    const review = await stageHomesMobileListingReview(ctx.db, session, {
      listingId,
      expectedVersion: requireInteger(body.expectedVersion, "expectedVersion"),
    });
    const draft = await requireDraft(ctx.db, session, listingId);
    ctx.sendJson(200, {
      review,
      card: homesListingDraftReviewCard(draft, { summary: review.summary, confirmationToken: review.confirmationToken }),
    });
    return;
  }

  if (segments.length === 2 && segments[1] === "publish" && method === "POST") {
    const body = await ctx.readJsonBody<{ confirmationToken?: string; confirmationEventId?: string }>();
    let matchingFailure: { cause: unknown } | undefined;
    let matchingWarning: string | undefined;
    let draft: HomesMobileListingOwnerView;
    try {
      draft = await ctx.db.transaction(async db => {
        const previous = await db.queryOne<{ status: string }>("SELECT l.status FROM homes_listings l JOIN homes_participants p ON p.id=l.owner_participant_id AND p.tenant_id=l.tenant_id WHERE l.tenant_id=$1 AND l.id=$2 AND p.canonical_phone=$3 FOR UPDATE OF l", [session.tenantId, listingId, session.canonicalPhone]);
        const published = await publishHomesMobileListing(db, session, {
          listingId,
          confirmationToken: requireText(body.confirmationToken, "confirmationToken"),
          ...(body.confirmationEventId ? { confirmationEventId: body.confirmationEventId } : {}),
        });
        try {
          await dependencies.onPublished?.({ db, tenantId: session.tenantId, listingId });
        } catch (error) {
          if (previous?.status === "published") matchingFailure = { cause: error };
          throw error;
        }
        return published;
      });
    } catch (error) {
      if (!matchingFailure || error !== matchingFailure.cause) throw error;
      const current = await getHomesMobileListingDraft(ctx.db, session, { listingId });
      if (!current) throw error;
      draft = current;
      if (current.status === "published") matchingWarning = "Your apartment is published. Matching could not refresh right now. Retry matching when you are ready.";
      console.error("homes.listing.matching_refresh_failed", listingId);
    }
    ctx.sendJson(200, { draft, card: homesListingDraftReviewCard(draft), ...(matchingWarning ? { matchingWarning } : {}) });
    return;
  }

  if (segments.length === 3 && segments[1] === "publish" && segments[2] === "cancel" && method === "POST") {
    const body = await ctx.readJsonBody<{ confirmationToken?: string }>();
    const draft = await cancelHomesMobileListingReview(ctx.db, session, {
      listingId,
      confirmationToken: requireText(body.confirmationToken, "confirmationToken"),
    });
    ctx.sendJson(200, { draft });
    return;
  }

  if (segments.length === 2 && segments[1] === "withdraw" && method === "POST") {
    const body = await ctx.readJsonBody<{ sourceEventId?: string }>();
    const draft = await withdrawHomesMobileListing(ctx.db, session, {
      listingId,
      ...(body.sourceEventId ? { sourceEventId: body.sourceEventId } : {}),
    });
    ctx.sendJson(200, { draft });
    return;
  }

  throw new HomesListingsError("invalid_request", "That listing route is not available.", 404);
}

async function draftRoute(
  ctx: HomesMobileListingsRouteContext,
  dependencies: HomesListingsRouteDependencies,
  session: Awaited<ReturnType<HomesMobileListingsRouteContext["requireSession"]>>,
  segments: string[],
): Promise<void> {
  const method = ctx.method.toUpperCase();

  if (segments.length === 0) {
    if (method === "GET") {
      const draft = await getHomesMobileListingDraft(ctx.db, session);
      ctx.sendJson(200, { draft: draft ?? null });
      return;
    }
    if (method === "POST") {
      const body = await ctx.readJsonBody<{ sourceEventId?: string }>();
      const started = await startHomesMobileListingDraft(ctx.db, session, {
        ...(body.sourceEventId ? { sourceEventId: body.sourceEventId } : {}),
      });
      const draft = await requireDraft(ctx.db, session, started.listing.id);
      ctx.sendJson(201, { draft, created: started.created });
      return;
    }
    throw new HomesListingsError("invalid_request", "That listing route is not available.", 405);
  }

  const listingId = segments[0]!;

  if (segments.length === 1 && method === "GET") {
    const draft = await requireDraft(ctx.db, session, listingId);
    ctx.sendJson(200, { draft });
    return;
  }

  if (segments.length === 2 && segments[1] === "role" && method === "PUT") {
    const body = await ctx.readJsonBody<{ listerRole?: string; agencyName?: string }>();
    const draft = await setHomesMobileListingRole(ctx.db, session, {
      listingId,
      listerRole: requireListerRole(body.listerRole),
      ...(body.agencyName ? { agencyName: body.agencyName } : {}),
    });
    ctx.sendJson(200, { draft });
    return;
  }

  if (segments.length === 2 && segments[1] === "details" && method === "PATCH") {
    const body = await ctx.readJsonBody<Record<string, unknown>>();
    const draft = await updateHomesMobileListingDetails(ctx.db, session, {
      listingId,
      expectedVersion: requireInteger(body.expectedVersion, "expectedVersion"),
      ...(typeof body.apartmentType === "string" ? { apartmentType: body.apartmentType } : {}),
      ...(typeof body.rentMinorUnits === "number" ? { rentMinorUnits: body.rentMinorUnits } : {}),
      ...(body.rentPeriod === "monthly" || body.rentPeriod === "annual" ? { rentPeriod: body.rentPeriod } : {}),
      ...(typeof body.rentPeriodsDueUpfront === "number" ? { rentPeriodsDueUpfront: body.rentPeriodsDueUpfront } : {}),
      ...(typeof body.availabilityDate === "string" ? { availabilityDate: body.availabilityDate } : {}),
      ...(typeof body.areaLabel === "string" ? { areaLabel: body.areaLabel } : {}),
      ...(typeof body.feesConfirmed === "boolean" ? { feesConfirmed: body.feesConfirmed } : {}),
    });
    ctx.sendJson(200, { draft, card: homesListingMissingFieldsCard(draft) });
    return;
  }

  if (segments.length === 2 && segments[1] === "fees" && method === "PUT") {
    const body = await ctx.readJsonBody<Record<string, unknown>>();
    const draft = await replaceHomesMobileListingFee(ctx.db, session, {
      listingId,
      expectedVersion: requireInteger(body.expectedVersion, "expectedVersion"),
      label: requireText(body.label, "label"),
      amountMinorUnits: requireInteger(body.amountMinorUnits, "amountMinorUnits"),
      cadence: requireCadence(body.cadence),
      ...(body.dueTiming === "upfront" || body.dueTiming === "later" || body.dueTiming === "unknown" ? { dueTiming: body.dueTiming } : {}),
      ...(typeof body.refundable === "boolean" ? { refundable: body.refundable } : {}),
      ...(typeof body.periodsDueUpfront === "number" ? { periodsDueUpfront: body.periodsDueUpfront } : {}),
    });
    ctx.sendJson(200, { draft, card: homesListingMissingFieldsCard(draft) });
    return;
  }

  if (segments.length === 3 && segments[1] === "fees" && method === "DELETE") {
    const draft = await removeHomesMobileListingFee(ctx.db, session, { listingId, feeId: segments[2]! });
    ctx.sendJson(200, { draft, card: homesListingMissingFieldsCard(draft) });
    return;
  }

  if (segments.length === 3 && segments[1] === "fees" && segments[2] === "confirm-none" && method === "POST") {    const body = await ctx.readJsonBody<{ expectedVersion?: number }>();
    const draft = await confirmHomesMobileListingNoFees(ctx.db, session, {
      listingId,
      expectedVersion: requireInteger(body.expectedVersion, "expectedVersion"),
    });
    ctx.sendJson(200, { draft, card: homesListingMissingFieldsCard(draft) });
    return;
  }

  if (segments.length === 2 && segments[1] === "location" && method === "POST") {
    const body = await ctx.readJsonBody<{ expectedVersion?: number; latitude?: number; longitude?: number }>();
    const draft = await setHomesMobileListingLocation(ctx.db, session, {
      listingId,
      expectedVersion: requireInteger(body.expectedVersion, "expectedVersion"),
      latitude: requireNumber(body.latitude, "latitude"),
      longitude: requireNumber(body.longitude, "longitude"),
    });
    ctx.sendJson(200, { draft, card: homesListingMissingFieldsCard(draft) });
    return;
  }

  if (segments.length === 2 && segments[1] === "media" && method === "POST") {
    const upload = await readMediaUpload(ctx);
    const result = await addHomesMobileListingMedia(ctx.db, dependencies.storage, session, {
      listingId,
      expectedVersion: upload.expectedVersion,
      classification: upload.classification,
      clientMediaId: upload.clientMediaId,
      file: upload.file,
    });
    ctx.sendJson(201, { draft: result.view, media: result.media, duplicate: result.duplicate });
    return;
  }

  if (segments.length === 3 && segments[1] === "media" && method === "DELETE") {
    const draft = await removeHomesMobileListingMedia(ctx.db, dependencies.storage, session, {
      listingId,
      mediaId: segments[2]!,
    });
    ctx.sendJson(200, { draft });
    return;
  }

  throw new HomesListingsError("invalid_request", "That listing route is not available.", 404);
}

async function requireDraft(
  db: HomesMobileListingsRouteContext["db"],
  session: Awaited<ReturnType<HomesMobileListingsRouteContext["requireSession"]>>,
  listingId: string,
): Promise<HomesMobileListingOwnerView> {
  const draft = await getHomesMobileListingDraft(db, session, { listingId });
  if (!draft) throw new HomesListingsError("not_found", "That listing is not available in your account.", 404);
  return draft;
}

type MediaUpload = {
  expectedVersion: number;
  classification: "interior" | "walkthrough" | "exterior" | "surroundings";
  clientMediaId: string;
  file: { contentType: string; data: Buffer; fileName: string };
};

async function readMediaUpload(
  ctx: HomesMobileListingsRouteContext,
): Promise<MediaUpload> {
  const contentType = (ctx.req.headers["content-type"] ?? "").split(";")[0]?.trim().toLowerCase() ?? "";
  if (contentType === "application/json") {
    const body = await ctx.readJsonBody<Record<string, unknown>>();
    const base64 = requireText(body.dataBase64, "dataBase64");
    if (base64.length > Math.ceil(HOMES_MOBILE_MAX_UPLOAD_BYTES / 3) * 4 || !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(base64)) {
      throw new HomesListingsError("upload_denied", "That file is too large or could not be read.", 413);
    }
    const data = Buffer.from(base64, "base64");
    if (data.byteLength === 0) throw new HomesListingsError("upload_denied", "That file is empty.", 400);
    return {
      expectedVersion: requireInteger(body.expectedVersion, "expectedVersion"),
      classification: requireClassification(body.classification),
      clientMediaId: requireText(body.clientMediaId, "clientMediaId"),
      file: {
        contentType: requireText(body.contentType, "contentType"),
        data,
        fileName: requireText(body.fileName, "fileName"),
      },
    };
  }
  const query = ctx.url.searchParams;
  const data = await readRawBody(ctx.req, HOMES_MOBILE_MAX_UPLOAD_BYTES);
  if (data.byteLength === 0) throw new HomesListingsError("upload_denied", "That file is empty.", 400);
  return {
    expectedVersion: requireInteger(Number(query.get("expectedVersion") ?? NaN), "expectedVersion"),
    classification: requireClassification(query.get("classification")),
    clientMediaId: requireText(query.get("clientMediaId"), "clientMediaId"),
    file: {
      contentType: contentType || "application/octet-stream",
      data,
      fileName: query.get("fileName") ?? "listing-media",
    },
  };
}

async function readRawBody(req: IncomingMessage, limit: number): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let bytes = 0;
  for await (const chunk of req) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    bytes += buffer.byteLength;
    if (bytes > limit) throw new HomesListingsError("upload_denied", "That file is too large for a listing photo or walkthrough.", 413);
    chunks.push(buffer);
  }
  return Buffer.concat(chunks);
}

function requireText(value: unknown, field: string): string {
  if (typeof value !== "string" || !value.trim()) throw new HomesListingsError("invalid_request", `${field} is required.`, 400);
  return value.trim();
}

function requireInteger(value: unknown, field: string): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value)) {
    throw new HomesListingsError("invalid_request", `${field} must be an integer.`, 400);
  }
  return value;
}

function requireNumber(value: unknown, field: string): number {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    throw new HomesListingsError("invalid_request", `${field} must be a number.`, 400);
  }
  return value;
}

function requireListerRole(value: unknown): HomesListerRole {
  if (value !== "moving_out" && value !== "landlord" && value !== "agent") {
    throw new HomesListingsError("invalid_request", "Choose whether you are moving out, a landlord or an agent.", 400);
  }
  return value;
}

function requireClassification(value: unknown): MediaUpload["classification"] {
  if (value !== "interior" && value !== "walkthrough" && value !== "exterior" && value !== "surroundings") {
    throw new HomesListingsError("invalid_request", "Choose interior, walkthrough, exterior or surroundings media.", 400);
  }
  return value;
}

function requireCadence(value: unknown): "one_time" | "monthly" | "annual" | "unknown" {
  if (value !== "one_time" && value !== "monthly" && value !== "annual" && value !== "unknown") {
    throw new HomesListingsError("invalid_request", "Choose how often the fee applies.", 400);
  }
  return value;
}

export const toListingsError = mapHomesListingsError;
