export type RentalFeeType = {
  id: string; version: number; displayName: string; shortName?: string; aliases: string[];
  acceptsFixed: boolean; acceptsPercentage: boolean; percentageBases: string[]; maxPercentageBasisPoints: number;
  normallyIncluded: boolean; paymentStages: { id: string; label: string; allowIncluded?: boolean }[]; defaultPaymentStage: string;
  refundabilityRequired: boolean; customNameRequired: boolean; active: boolean;
};
export type RentalChargeInput = {
  feeTypeId: string; feePolicyVersion: number; amount?: string; percentage?: string; calculationBase?: string;
  inclusion: "included" | "separate" | "unconfirmed"; paymentStage?: string;
  refundable?: boolean; customName?: string; explanation?: string;
};
export type RentalCostsInput = {
  rent: string; rentPeriod: "monthly" | "annual"; rentPeriods: number;
  charges: RentalChargeInput[]; enteredTotalPackage?: string; otherChargesConfirmed: boolean; originalDescription?: string;
};
export type RentalCharge = {
  feeTypeId: string; feePolicyVersion: number; label: string; shortName?: string;
  amountMinorUnits?: number; percentageBasisPoints?: number; calculationBase?: string; calculationBaseMinorUnits?: number;
  inclusion: RentalChargeInput["inclusion"]; paymentStage?: string; paymentTiming?: string; refundable?: boolean;
  explanation?: string; confirmedBy: string;
};
export type RentalCostBreakdown = {
  schemaVersion: "homes-rental-costs-v1"; listingVersion?: number; rentMinorUnits: number; rentPeriod: "monthly" | "annual"; rentPeriods: number;
  rentTotalMinorUnits: number; charges: RentalCharge[]; calculatedTotalPackageMinorUnits: number; enteredTotalPackageMinorUnits?: number;
  totalPackageMinorUnits?: number; complete: boolean; unknowns: string[]; errors: { field: string; message: string }[];
  originalDescription?: string;
};

export type RentalCostReview = { id: string; listingId: string; listingVersion: number; digest: string; expiresAt: string; input: RentalCostsInput; breakdown: RentalCostBreakdown; previous?: RentalCostBreakdown; previousLegacy?: { lines: string[]; knownMinorUnits: number; complete: boolean }; confirmedListingVersion?: number };
export type RentalCostExtraction = { originalDescription: string; apartmentType?: string; areaLabel?: string; publicAreaLabel?: string; input: Partial<RentalCostsInput>; clarification?: { field: string; question: string }; notices: string[] };
// Display-only projection of the mover lane's homes-mover-thank-you-status-v1 contract.
export type MoverThankYouDisplay = {
  schemaVersion: "homes-mover-thank-you-status-v1";
  outsideTotalPackage: true; paymentAmountMinorUnits: number; explanation: string; seekerState: string;
  disclosure: { neoAgentFeeMinorUnits: 0; recipient: string; due: string; ifNoHandover: string; thirdPartyFeesNotice: string };
};
