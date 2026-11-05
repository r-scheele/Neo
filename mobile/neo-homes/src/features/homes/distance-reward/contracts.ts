import { z } from "zod";

const money = z.number().int().positive().max(Number.MAX_SAFE_INTEGER);
export const workplacePointSchema = z.object({ latitude: z.number().min(-90).max(90), longitude: z.number().min(-180).max(180) });
export const workplaceSchema = z.object({ label: z.string().nullable(), point: workplacePointSchema.nullable(),
  source: z.enum(["place_search", "manual", "device"]).nullable(), version: z.number().int().nonnegative() });
export const workplaceComparisonSchema = z.object({ matchId: z.string(), listingId: z.string(), workplaceLabel: z.string(),
  publicApartmentLabel: z.string(),
  distanceKm: z.number().nonnegative().nullable(), distanceBasis: z.enum(["public_area", "property"]), approximate: z.boolean(),
  measurement: z.literal("straight_line"), explanation: z.string() });

// Versioned separately from apartment costs. Consumers must render it outside Total package.
export const moverThankYouDisclosureV1Schema = z.object({
  schemaVersion: z.literal("homes-mover-thank-you-v1"), notice: z.string(), sandbox: z.boolean(), policyVersion: z.string(),
  listingId: z.string(), listingVersion: z.number().int().positive(), matchId: z.string(), neoAgentFeeMinorUnits: z.literal(0),
  publicApartmentLabel: z.string(),
  thankYouMinorUnits: money, currency: z.literal("NGN"), recipient: z.literal("The verified person moving out"), due: z.string(),
  ifNoHandover: z.string(), outsideTotalPackage: z.literal(true), paymentAmountMinorUnits: money, thirdPartyFeesNotice: z.string(),
}).refine((value) => value.thankYouMinorUnits === value.paymentAmountMinorUnits, "The displayed thank-you must match the payment amount.");

export const moverStateSchema = z.enum(["not_eligible", "potential_thank_you", "waiting_for_successful_handover", "waiting_for_seeker_confirmation",
  "waiting_for_payment", "under_review", "earned", "payout_scheduled", "paid", "rejected_or_reversed"]);
export const moverThankYouStatusV1Schema = z.object({ schemaVersion: z.literal("homes-mover-thank-you-status-v1"), rewardId: z.string(),
  listingId: z.string(), matchId: z.string(), viewer: z.enum(["seeker", "outgoing_occupant"]), disclosure: moverThankYouDisclosureV1Schema,
  disclosureDigest: z.string(), accepted: z.boolean(), seekerConfirmedHandover: z.boolean(), outgoingOccupantConfirmedHandover: z.boolean(),
  seekerState: z.enum(["not_due_yet", "ready_to_pay", "secure_payment_pending", "payment_confirmed", "payment_failed", "disputed", "refunded"]),
  moverState: moverStateSchema, explanation: z.string(), canPay: z.boolean(), canConfirmHandover: z.boolean(), paymentAmountMinorUnits: money,
  outsideTotalPackage: z.literal(true), productionPaymentEnabled: z.literal(false), productionPayoutEnabled: z.literal(false),
}).refine((value) => value.paymentAmountMinorUnits === value.disclosure.paymentAmountMinorUnits
  && value.listingId === value.disclosure.listingId && value.matchId === value.disclosure.matchId,
"The thank-you status must match its accepted apartment and amount.");
export type HomesWorkplace = z.infer<typeof workplaceSchema>;
export type HomesWorkplaceComparison = z.infer<typeof workplaceComparisonSchema>;
export type HomesMoverThankYouDisclosureV1 = z.infer<typeof moverThankYouDisclosureV1Schema>;
export type HomesMoverThankYouStatusV1 = z.infer<typeof moverThankYouStatusV1Schema>;
