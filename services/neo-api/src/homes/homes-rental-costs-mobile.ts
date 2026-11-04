import { publicRentalCostBreakdown } from "./homes-costs";
import type { AppDatabase } from "../shared/db";
import { calculateRentalCosts, confirmRentalCostReview, extractRentalCosts, legacyRentalCostEntry, listRentalFeeTypes, RentalCostError, stageRentalCostReview, validateRentalCostDraft, type RentalCostsInput } from "./homes-rental-costs";

// The shared mobile router supplies verified sessions. This feature never creates an identity.
export type RentalCostsRouteContext = {
  db: AppDatabase; url: URL; method: string;
  requireSession: () => Promise<{ tenantId: string; participantId: string; conversationIdentity: string }>;
  requireStaffSession: () => Promise<{ tenantId: string; participantId: string; staffRole: string }>;
  readJsonBody: <T = Record<string, unknown>>() => Promise<T>;
  sendJson: (status: number, body: unknown) => void;
};

export function createRentalCostsHandler(dependencies: { onPublishedChange?: (db: AppDatabase, input: { tenantId: string; participantId: string; listingId: string; listingVersion: number }) => Promise<void> } = {}) {
  return async (ctx: RentalCostsRouteContext): Promise<boolean> => {
    const prefix = "/api/homes/rental-costs";
    const path = ctx.url.pathname.replace(/\/+$/, "");
    if (!path.startsWith(`${prefix}/`)) return false;
    try {
      const session = await ctx.requireSession();
      const method = ctx.method.toUpperCase();
      if (path === `${prefix}/fee-types` && method === "GET") { ctx.sendJson(200, { feeTypes: await listRentalFeeTypes(ctx.db) }); return true; }
      if (path === `${prefix}/extract` && method === "POST") {
        const body = await ctx.readJsonBody<{ description: string }>();
        ctx.sendJson(200, extractRentalCosts(body.description, await listRentalFeeTypes(ctx.db))); return true;
      }
      const match = /^\/api\/homes\/rental-costs\/(listings|matches|staff)\/([^/]+)(?:\/(draft|review|confirm|preview))?$/.exec(path);
      if (!match) throw new RentalCostError("Route", "That cost route is not available.", 404);
      const [, kind, listingOrMatchId, action] = match;
      if (kind === "matches" && method === "GET" && !action) {
        const row = await ctx.db.queryOne(`SELECT l.rental_costs_json, l.version, m.listing_version FROM homes_matches m JOIN homes_listings l ON l.id=m.listing_id AND l.tenant_id=m.tenant_id
          WHERE m.tenant_id=$1 AND m.id=$2 AND m.seeker_participant_id=$3 AND l.status='published'`, [session.tenantId, listingOrMatchId, session.participantId]);
        if (!row) throw new RentalCostError("Match", "That apartment is not available in your account.", 404);
        if (row.version !== row.listing_version) throw new RentalCostError("Match", "Apartment costs changed. Refresh your matches before expressing interest.", 409);
        const costs = row.rental_costs_json ? JSON.parse(String(row.rental_costs_json)) : null;
        ctx.sendJson(200, { costs: costs ? publicRentalCostBreakdown(costs) : null, listingVersion: row.version }); return true;
      }
      if (kind === "staff" && method === "GET" && !action) {
        const staff = await ctx.requireStaffSession();
        const row = await ctx.db.queryOne("SELECT rental_costs_json,version FROM homes_listings WHERE tenant_id=$1 AND id=$2", [staff.tenantId, listingOrMatchId]);
        if (!row) throw new RentalCostError("Listing", "Listing not found.", 404);
        ctx.sendJson(200, { costs: row.rental_costs_json ? publicRentalCostBreakdown(JSON.parse(String(row.rental_costs_json))) : null, listingVersion: row.version }); return true;
      }
      if (kind !== "listings") throw new RentalCostError("Route", "That cost route is not available.", 404);
      const listing = await ctx.db.queryOne("SELECT conversation_identity,rental_costs_json,version,status FROM homes_listings WHERE tenant_id=$1 AND id=$2 AND owner_participant_id=$3", [session.tenantId, listingOrMatchId, session.participantId]);
      if (!listing) throw new RentalCostError("Listing", "Listing is not available in this account.", 404);
      const scope = { tenantId: session.tenantId, listingId: listingOrMatchId!, ownerParticipantId: session.participantId, actorId: session.participantId, conversationIdentity: String(listing.conversation_identity) };
      if (method === "GET" && !action) {
        const costs = listing.rental_costs_json ? JSON.parse(String(listing.rental_costs_json)) : null;
        const draft = await ctx.db.queryOne("SELECT input_json FROM homes_rental_cost_drafts WHERE tenant_id=$1 AND listing_id=$2 AND owner_participant_id=$3", [scope.tenantId, scope.listingId, scope.ownerParticipantId]);
        const review = await ctx.db.queryOne(`SELECT input_json FROM homes_rental_cost_reviews WHERE tenant_id=$1 AND listing_id=$2 AND owner_participant_id=$3
          AND ((listing_version=$4 AND confirmed_at IS NULL) OR confirmed_listing_version=$5)
          ORDER BY CASE WHEN confirmed_at IS NULL THEN 0 ELSE 1 END,created_at DESC,id DESC LIMIT 1`, [scope.tenantId, scope.listingId, scope.ownerParticipantId, listing.version, costs?.listingVersion ?? null]);
        const input = draft ? JSON.parse(String(draft.input_json)) : review ? JSON.parse(String(review.input_json)) : (await legacyRentalCostEntry(ctx.db, scope)).input;
        validateRentalCostDraft(input);
        ctx.sendJson(200, { costs, input, listingVersion: listing.version }); return true;
      }
      const body = await ctx.readJsonBody<Record<string, unknown>>();
      if (action === "draft" && method === "PUT") {
        const serialized = JSON.stringify(body.costs);
        if (!body.costs || typeof body.costs !== "object" || Array.isArray(body.costs) || serialized.length > 30000) throw new RentalCostError("Costs", "Enter a bounded cost draft.");
        validateRentalCostDraft(body.costs);
        await ctx.db.transaction(async tx => {
          const current = await tx.queryOne("SELECT version,status FROM homes_listings WHERE id=$1 AND tenant_id=$2 AND owner_participant_id=$3 FOR UPDATE", [scope.listingId, scope.tenantId, scope.ownerParticipantId]);
          if (!current || !["draft", "review", "published"].includes(String(current.status))) throw new RentalCostError("Listing", "This listing cannot be edited.", 409);
          if (body.expectedVersion !== current.version) throw new RentalCostError("Listing", "Listing changed. Refresh before saving.", 409);
          await tx.execute(`INSERT INTO homes_rental_cost_drafts(tenant_id,listing_id,owner_participant_id,input_json,updated_at) VALUES($1,$2,$3,$4,$5)
            ON CONFLICT(tenant_id,listing_id) DO UPDATE SET input_json=EXCLUDED.input_json,updated_at=EXCLUDED.updated_at`, [scope.tenantId, scope.listingId, scope.ownerParticipantId, serialized, new Date().toISOString()]);
        });
        ctx.sendJson(200, { saved: true }); return true;
      }
      if (action === "preview" && method === "POST") { ctx.sendJson(200, { breakdown: calculateRentalCosts(body.costs as RentalCostsInput, await listRentalFeeTypes(ctx.db)) }); return true; }
      if (action === "review" && method === "POST") {
        const review = await stageRentalCostReview(ctx.db, { ...scope, expectedVersion: body.expectedVersion as number, requestKey: body.requestKey as string, costs: body.costs as RentalCostsInput });
        ctx.sendJson(200, { review }); return true;
      }
      if (action === "confirm" && method === "POST") {
        const review = await confirmRentalCostReview(ctx.db, { ...scope, reviewId: body.reviewId as string, digest: body.digest as string, confirmed: body.confirmed as boolean, ...(dependencies.onPublishedChange ? { onPublishedChange: (db: AppDatabase, listingVersion: number) => dependencies.onPublishedChange!(db, { tenantId: session.tenantId, participantId: session.participantId, listingId: scope.listingId, listingVersion }) } : {}) });
        ctx.sendJson(200, { review }); return true;
      }
      throw new RentalCostError("Route", "That cost action is not available.", 405);
    } catch (error) {
      if (error instanceof RentalCostError) { ctx.sendJson(error.status, { error: error.status === 409 ? "conflict" : "invalid_costs", field: error.field, message: error.message }); return true; }
      // Authentication and unexpected failures retain the owning router's handling.
      throw error;
    }
  };
}
