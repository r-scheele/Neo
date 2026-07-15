import type { Currency, PayoutRecipientType } from "../domain";

export const ACTIVE_SETTLEMENT_POLICY_VERSION = "platform-collected-ngn-v1" as const;

export type SettlementPolicyVersion = typeof ACTIVE_SETTLEMENT_POLICY_VERSION;
export type SettlementReleaseState = "held" | "releasable";
export type SettlementOwner = "merchant" | "creator" | "courier" | "neo";

export type SettlementOwnerAmounts = Record<SettlementOwner, number>;

export type SettlementPolicy = {
  version: SettlementPolicyVersion;
  effectiveAt: string;
  fundsFlowModel: "platform_collected";
  currency: "NGN";
  discountOwner: "merchant";
  pspChargeOwner: "neo";
  refundAndChargebackRule: "reverse_original_allocation";
  reserveRule: "hold_merchant_and_creator_until_completed_without_open_case";
  taxRule: "unsupported_fail_closed";
  roundingRule: "integer_minor_units_floor_percentage_residual_to_merchant";
  payoutLimitRule: "provider_contract_bounds_required";
};

export type SettlementAllocation = {
  policyVersion: SettlementPolicyVersion;
  fundsFlowModel: SettlementPolicy["fundsFlowModel"];
  currency: Currency;
  capturedAmount: number;
  capturedOwners: SettlementOwnerAmounts;
  allocatedAmount: number;
  refunds: SettlementOwnerAmounts;
  refundedAmount: number;
  netOwners: SettlementOwnerAmounts;
  netCapturedAmount: number;
  held: Pick<SettlementOwnerAmounts, "merchant" | "creator">;
  eligible: Pick<SettlementOwnerAmounts, "merchant" | "creator">;
  pspCharge?: number;
  pspChargeOwner: "neo";
  neoNetRevenue?: number;
  executionBlockers: Array<"missing_psp_charge" | "settlement_held">;
};

export class SettlementPolicyError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SettlementPolicyError";
  }
}

export const PLATFORM_COLLECTED_NGN_V1: Readonly<SettlementPolicy> = Object.freeze({
  version: ACTIVE_SETTLEMENT_POLICY_VERSION,
  effectiveAt: "2026-07-15T00:00:00.000Z",
  fundsFlowModel: "platform_collected",
  currency: "NGN",
  discountOwner: "merchant",
  pspChargeOwner: "neo",
  refundAndChargebackRule: "reverse_original_allocation",
  reserveRule: "hold_merchant_and_creator_until_completed_without_open_case",
  taxRule: "unsupported_fail_closed",
  roundingRule: "integer_minor_units_floor_percentage_residual_to_merchant",
  payoutLimitRule: "provider_contract_bounds_required",
});

const SETTLEMENT_POLICIES = new Map<string, Readonly<SettlementPolicy>>([
  [PLATFORM_COLLECTED_NGN_V1.version, PLATFORM_COLLECTED_NGN_V1],
]);

export function getSettlementPolicy(version: string | undefined): Readonly<SettlementPolicy> {
  if (!version) throw new SettlementPolicyError("Settlement policy version is required.");
  const policy = SETTLEMENT_POLICIES.get(version);
  if (!policy) throw new SettlementPolicyError(`Unsupported settlement policy version: ${version}`);
  return policy;
}

export function percentageOfMinorUnits(amount: number, basisPoints: number): number {
  assertNonNegativeMinorUnits(amount, "Percentage amount");
  assertNonNegativeMinorUnits(basisPoints, "Percentage basis points");
  if (basisPoints > 10_000) throw new SettlementPolicyError("Percentage basis points cannot exceed 10000.");
  const result = (BigInt(amount) * BigInt(basisPoints)) / 10_000n;
  if (result > BigInt(Number.MAX_SAFE_INTEGER)) {
    throw new SettlementPolicyError("Percentage result exceeds safe integer minor units.");
  }
  return Number(result);
}

export function allocateSettlement(input: {
  policyVersion: string | undefined;
  order: {
    subtotal: number;
    deliveryFee: number;
    serviceFee: number;
    discount: number;
    total: number;
    currency: Currency;
  };
  capturedAmount: number;
  creatorCommission: number;
  pspCharge: number | undefined;
  taxAmount: number;
  releaseState: SettlementReleaseState;
  refunds?: Partial<SettlementOwnerAmounts>;
}): SettlementAllocation {
  const policy = getSettlementPolicy(input.policyVersion);
  if (input.order.currency !== policy.currency) {
    throw new SettlementPolicyError(`Settlement policy ${policy.version} supports NGN only.`);
  }

  const values: Array<[string, number]> = [
    ["Order subtotal", input.order.subtotal],
    ["Delivery fee", input.order.deliveryFee],
    ["Service fee", input.order.serviceFee],
    ["Discount", input.order.discount],
    ["Creator commission", input.creatorCommission],
    ["Tax amount", input.taxAmount],
  ];
  for (const [label, value] of values) assertNonNegativeMinorUnits(value, label);
  if (input.pspCharge !== undefined) assertNonNegativeMinorUnits(input.pspCharge, "PSP charge");

  if (input.taxAmount !== 0) {
    throw new SettlementPolicyError("Tax allocation is unsupported until a reviewed tax rule is configured.");
  }
  if (input.order.discount > input.order.subtotal) {
    throw new SettlementPolicyError("Seller-funded discount cannot exceed merchandise subtotal.");
  }

  const expectedTotal = input.order.subtotal + input.order.deliveryFee + input.order.serviceFee - input.order.discount;
  assertNonNegativeMinorUnits(input.order.total, "Order total");
  assertNonNegativeMinorUnits(input.capturedAmount, "Captured amount");
  if (input.order.total !== expectedTotal) {
    throw new SettlementPolicyError("Order total does not match the settlement components.");
  }
  if (input.capturedAmount !== input.order.total) {
    throw new SettlementPolicyError("Captured amount does not match the order total.");
  }

  const discountedMerchandise = input.order.subtotal - input.order.discount;
  if (input.creatorCommission > discountedMerchandise) {
    throw new SettlementPolicyError("Creator commission cannot exceed discounted merchandise proceeds.");
  }

  const capturedOwners: SettlementOwnerAmounts = {
    merchant: discountedMerchandise - input.creatorCommission,
    creator: input.creatorCommission,
    courier: input.order.deliveryFee,
    neo: input.order.serviceFee,
  };
  const allocatedAmount = sumOwnerAmounts(capturedOwners);
  if (allocatedAmount !== input.capturedAmount) {
    throw new SettlementPolicyError("Captured amount was not allocated exactly once.");
  }

  const refunds = ownerAmounts(input.refunds);
  for (const owner of settlementOwners) {
    if (refunds[owner] > capturedOwners[owner]) {
      throw new SettlementPolicyError(`Refund reversal exceeds the original ${owner} allocation.`);
    }
  }
  const refundedAmount = sumOwnerAmounts(refunds);
  const netOwners = mapOwnerAmounts((owner) => capturedOwners[owner] - refunds[owner]);
  const netCapturedAmount = sumOwnerAmounts(netOwners);
  if (netCapturedAmount !== input.capturedAmount - refundedAmount) {
    throw new SettlementPolicyError("Refund reversal does not reconcile to the captured allocation.");
  }

  const releasable = input.releaseState === "releasable";
  const held = {
    merchant: releasable ? 0 : netOwners.merchant,
    creator: releasable ? 0 : netOwners.creator,
  };
  const eligible = {
    merchant: releasable ? netOwners.merchant : 0,
    creator: releasable ? netOwners.creator : 0,
  };
  const executionBlockers: SettlementAllocation["executionBlockers"] = [];
  if (input.pspCharge === undefined) executionBlockers.push("missing_psp_charge");
  if (!releasable) executionBlockers.push("settlement_held");

  return {
    policyVersion: policy.version,
    fundsFlowModel: policy.fundsFlowModel,
    currency: input.order.currency,
    capturedAmount: input.capturedAmount,
    capturedOwners,
    allocatedAmount,
    refunds,
    refundedAmount,
    netOwners,
    netCapturedAmount,
    held,
    eligible,
    pspCharge: input.pspCharge,
    pspChargeOwner: policy.pspChargeOwner,
    neoNetRevenue: input.pspCharge === undefined ? undefined : netOwners.neo - input.pspCharge,
    executionBlockers,
  };
}

export function fullRefundFor(allocation: SettlementAllocation): SettlementOwnerAmounts {
  return { ...allocation.capturedOwners };
}

export function payoutAmountForRecipient(allocation: SettlementAllocation, recipientType: PayoutRecipientType): number {
  return recipientType === "merchant" ? allocation.netOwners.merchant : allocation.netOwners.creator;
}

export function assertPayoutExecutionAllowed(input: {
  policyVersion: string | undefined;
  allocation: SettlementAllocation | undefined;
  recipientType: PayoutRecipientType;
  amount: number;
  providerMinimum: number | undefined;
  providerMaximum: number | undefined;
  recoveryOffset?: number;
}): void {
  const policy = getSettlementPolicy(input.policyVersion);
  if (!input.allocation) throw new SettlementPolicyError("Settlement allocation is required before payout execution.");
  if (input.allocation.policyVersion !== policy.version) {
    throw new SettlementPolicyError("Settlement allocation policy version does not match the payout policy version.");
  }
  if (input.allocation.executionBlockers.length > 0) {
    throw new SettlementPolicyError(`Payout execution is blocked: ${input.allocation.executionBlockers.join(", ")}.`);
  }

  assertNonNegativeMinorUnits(input.amount, "Payout amount");
  if (input.amount === 0) throw new SettlementPolicyError("Payout amount must be greater than zero.");
  const recoveryOffset = input.recoveryOffset ?? 0;
  assertNonNegativeMinorUnits(recoveryOffset, "Settlement recovery offset");
  const expectedAmount = input.allocation.eligible[input.recipientType] - recoveryOffset;
  if (expectedAmount < 0) throw new SettlementPolicyError("Settlement recovery offset exceeds the eligible allocation.");
  if (input.amount !== expectedAmount) {
    throw new SettlementPolicyError("Payout amount does not match the eligible policy allocation.");
  }
  if (input.providerMinimum === undefined || input.providerMaximum === undefined) {
    throw new SettlementPolicyError("Reviewed provider payout limits are required before payout execution.");
  }
  assertNonNegativeMinorUnits(input.providerMinimum, "Provider payout minimum");
  assertNonNegativeMinorUnits(input.providerMaximum, "Provider payout maximum");
  if (input.providerMinimum <= 0 || input.providerMaximum < input.providerMinimum) {
    throw new SettlementPolicyError("Provider payout limits are invalid.");
  }
  if (input.amount < input.providerMinimum || input.amount > input.providerMaximum) {
    throw new SettlementPolicyError("Payout amount is outside the reviewed provider limits.");
  }
}

export function settlementAllocationAuditSnapshot(allocation: SettlementAllocation) {
  return {
    policyVersion: allocation.policyVersion,
    fundsFlowModel: allocation.fundsFlowModel,
    currency: allocation.currency,
    capturedAmount: allocation.capturedAmount,
    capturedOwners: allocation.capturedOwners,
    refunds: allocation.refunds,
    netOwners: allocation.netOwners,
    held: allocation.held,
    eligible: allocation.eligible,
    pspCharge: allocation.pspCharge ?? null,
    pspChargeOwner: allocation.pspChargeOwner,
    neoNetRevenue: allocation.neoNetRevenue ?? null,
    executionBlockers: allocation.executionBlockers,
  };
}

const settlementOwners: SettlementOwner[] = ["merchant", "creator", "courier", "neo"];

function ownerAmounts(input: Partial<SettlementOwnerAmounts> | undefined): SettlementOwnerAmounts {
  return mapOwnerAmounts((owner) => {
    const amount = input?.[owner] ?? 0;
    assertNonNegativeMinorUnits(amount, `${owner} refund`);
    return amount;
  });
}

function mapOwnerAmounts(mapper: (owner: SettlementOwner) => number): SettlementOwnerAmounts {
  return {
    merchant: mapper("merchant"),
    creator: mapper("creator"),
    courier: mapper("courier"),
    neo: mapper("neo"),
  };
}

function sumOwnerAmounts(amounts: SettlementOwnerAmounts): number {
  return settlementOwners.reduce((sum, owner) => sum + amounts[owner], 0);
}

function assertNonNegativeMinorUnits(value: number, label: string): void {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new SettlementPolicyError(`${label} must be a non-negative integer in minor units.`);
  }
}
