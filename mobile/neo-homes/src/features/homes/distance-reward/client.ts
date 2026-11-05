import { z } from "zod";

import { apiFetch } from "@/lib/local-api";
import { moverStateSchema, moverThankYouDisclosureV1Schema, moverThankYouStatusV1Schema, workplaceComparisonSchema, workplacePointSchema, workplaceSchema, type HomesWorkplace } from "./contracts";

async function read<T>(path: string, schema: z.ZodType<T>, init?: RequestInit): Promise<T> {
  let response: Response;
  try { response = await apiFetch(`/api/homes/${path}`, init); }
  catch { throw new Error("Neo could not connect. Your changes are still here. Try again when the connection returns."); }
  const body: unknown = await response.json().catch(() => null);
  if (!response.ok) {
    if (response.status === 404) throw new Error("This feature is not available on this Neo server yet. Try again after it is updated.");
    if (response.status === 401) throw new Error("Verify your WhatsApp account to continue.");
    const message = body && typeof body === "object" && "message" in body && typeof body.message === "string" ? body.message : "This change could not be saved. Refresh and try again.";
    throw new Error(message);
  }
  const decoded = schema.safeParse(body);
  if (!decoded.success) throw new Error("Neo returned an unsupported response. Refresh the app before continuing.");
  return decoded.data;
}
const post = (body: unknown): RequestInit => ({ method: "POST", body: JSON.stringify(body) });
export const newHomesRequestKey = () => `${Date.now().toString(36)}_${Math.random().toString(36).slice(2)}`;
export const loadHomesWorkplace = () => read("workplace", z.object({ workplace: workplaceSchema }));
export const findHomesWorkplaces = (query: string) => read(`workplace/places?q=${encodeURIComponent(query)}`, z.object({ places: z.array(z.object({ id: z.string(), label: z.string(), point: workplacePointSchema, attribution: z.string() })) }));
export const saveHomesWorkplace = (input: { expectedVersion: number; sourceEventId: string; label: string; source: NonNullable<HomesWorkplace["source"]>; point?: NonNullable<HomesWorkplace["point"]> }) =>
  read("workplace", z.object({ workplace: workplaceSchema }), { method: "PUT", body: JSON.stringify(input) });
export const deleteHomesWorkplace = (expectedVersion: number, sourceEventId: string) => read("workplace", z.object({ workplace: workplaceSchema }), { method: "DELETE", body: JSON.stringify({ expectedVersion, sourceEventId }) });
export const loadHomesWorkplaceComparisons = (matchId?: string, sort = "default") => read(`workplace/comparisons?sort=${encodeURIComponent(sort)}${matchId ? `&matchId=${encodeURIComponent(matchId)}` : ""}`, z.object({ comparisons: z.array(workplaceComparisonSchema) }));
export const loadHomesThankYouStatus = (rewardId: string) => read(`mover-rewards/status?rewardId=${encodeURIComponent(rewardId)}`, moverThankYouStatusV1Schema);
export const prepareHomesThankYou = (matchId: string, sourceEventId: string) => read("mover-rewards/reviews", z.object({ rewardId: z.string(), digest: z.string(), disclosure: moverThankYouDisclosureV1Schema }), post({ matchId, sourceEventId }));
export const acceptHomesThankYou = (rewardId: string, digest: string, sourceEventId: string) => read("mover-rewards/accept", z.object({ accepted: z.literal(true) }), post({ rewardId, digest, accepted: true, sourceEventId }));
export const reviewHomesHandover = (rewardId: string) => read(`mover-rewards/handover?rewardId=${encodeURIComponent(rewardId)}`, z.object({ introductionId: z.string(), handoverDigest: z.string() }));
export const confirmHomesHandover = (rewardId: string, handoverDigest: string, sourceEventId: string) => read("mover-rewards/handover/confirm", z.object({ confirmed: z.literal(true) }), post({ rewardId, handoverDigest, confirmed: true, sourceEventId }));
export const payHomesThankYou = (rewardId: string, digest: string) => read("mover-rewards/payment", z.object({ status: z.string(), checkoutUrl: z.string().url().nullable() }), post({ rewardId, digest }));
export const loadHomesRewardBalance = (rewardId: string) => read(`mover-rewards/balance?rewardId=${encodeURIComponent(rewardId)}`, z.object({ eligibleMinorUnits: z.number().int().nonnegative(), heldMinorUnits: z.number().int().nonnegative(), blockers: z.array(z.string()), productionEnabled: z.literal(false) }));
export const loadHomesListingRelationships = () => read("mover-rewards/relationships", z.object({ relationships: z.array(z.object({ code: z.string(), label: z.string(), outgoing_occupant: z.boolean() })), occupancyDeclaration: z.string() }));
export const declareHomesMover = (input: { listingId: string; expectedVersion: number; relationshipCode: string; declaration?: string; sourceEventId: string }) => read("mover-rewards/declaration", z.object({ saved: z.literal(true) }), post(input));
export const loadHomesMoverEligibility = (listingId: string) => read(`mover-rewards/eligibility?listingId=${encodeURIComponent(listingId)}`, z.object({ schemaVersion: z.literal("homes-mover-eligibility-v1"), listingId: z.string(), listingVersion: z.number().int().positive(), relationshipCode: z.string().nullable(), state: moverStateSchema, verified: z.boolean(), explanation: z.string() }));
export const loadHomesThankYous = () => read("mover-rewards", z.object({ rewards: z.array(z.object({ id: z.string(), listing_id: z.string(), match_id: z.string(), publicApartmentLabel: z.string() })) }));
export const loadHomesMoverOffer = (matchId:string) => read(`mover-rewards/offer?matchId=${encodeURIComponent(matchId)}`,z.object({available:z.boolean()}));
export const reportHomesThankYouProblem = (rewardId: string, digest: string, sourceEventId: string) => read("mover-rewards/problem", z.object({ reported: z.literal(true) }), post({ rewardId, digest, sourceEventId, confirmed: true }));
export const loadHomesMoverDeclarations = () => read("mover-rewards/staff/declarations", z.object({ declarations: z.array(z.object({ listing_id:z.string(),match_id:z.string(),apartment_type:z.string().nullable(),area_label:z.string().nullable(),status:z.string() })) }));
export const loadHomesMoverOperations = () => read("mover-rewards/staff/queue", z.object({ items: z.array(z.object({ reward_id:z.string(),listing_id:z.string(),payment_status:z.string(),payout_status:z.string() })) }));
export const reviewHomesMoverDeclaration = (input: {listingId:string;matchId:string;decision:"verify"|"reject"|"revoke";currentOccupancyConfirmed:boolean;sourceEventId:string}) => read("mover-rewards/staff/declaration", z.object({reviewed:z.literal(true)}),post(input));
export const loadHomesMoverLedger = (rewardId:string) => read(`mover-rewards/staff/ledger?rewardId=${encodeURIComponent(rewardId)}`, z.object({ rewardId:z.string(),paymentStatus:z.string(),payoutStatus:z.string(),acceptedMinorUnits:z.number().int(),capturedMinorUnits:z.number().int(),currency:z.literal("NGN"),
  transactions:z.array(z.object({id:z.string(),transaction_type:z.string(),policy_version:z.string(),debit_total:z.number().int(),credit_total:z.number().int(),reversal_of_transaction_id:z.string().nullable()})),balanced:z.boolean(),productionPayoutEnabled:z.literal(false) }));
