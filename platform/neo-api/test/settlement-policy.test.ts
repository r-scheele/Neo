import assert from "node:assert/strict";
import test from "node:test";

import {
  ACTIVE_SETTLEMENT_POLICY_VERSION,
  PLATFORM_COLLECTED_NGN_V1,
  allocateSettlement,
  assertPayoutExecutionAllowed,
  fullRefundFor,
  getSettlementPolicy,
  percentageOfMinorUnits,
  settlementAllocationAuditSnapshot,
  type SettlementAllocation,
} from "../src/shared/finance/settlement-policy";

test("allocates every captured minor unit once across ordinary and adjusted orders", () => {
  const cases = [
    {
      name: "ordinary",
      input: { subtotal: 10_000, deliveryFee: 0, serviceFee: 0, discount: 0, creatorCommission: 0 },
      owners: { merchant: 10_000, creator: 0, courier: 0, neo: 0 },
    },
    {
      name: "seller-funded discount",
      input: { subtotal: 10_000, deliveryFee: 0, serviceFee: 0, discount: 1_000, creatorCommission: 0 },
      owners: { merchant: 9_000, creator: 0, courier: 0, neo: 0 },
    },
    {
      name: "delivery fee",
      input: { subtotal: 10_000, deliveryFee: 1_500, serviceFee: 0, discount: 0, creatorCommission: 0 },
      owners: { merchant: 10_000, creator: 0, courier: 1_500, neo: 0 },
    },
    {
      name: "service fee",
      input: { subtotal: 10_000, deliveryFee: 0, serviceFee: 500, discount: 0, creatorCommission: 0 },
      owners: { merchant: 10_000, creator: 0, courier: 0, neo: 500 },
    },
    {
      name: "creator attribution",
      input: { subtotal: 10_000, deliveryFee: 0, serviceFee: 0, discount: 0, creatorCommission: 1_000 },
      owners: { merchant: 9_000, creator: 1_000, courier: 0, neo: 0 },
    },
    {
      name: "mixed adjustments",
      input: { subtotal: 10_000, deliveryFee: 1_500, serviceFee: 500, discount: 1_000, creatorCommission: 900 },
      owners: { merchant: 8_100, creator: 900, courier: 1_500, neo: 500 },
    },
  ] as const;

  for (const fixture of cases) {
    const result = allocation({ ...fixture.input, pspCharge: 300 });
    assert.deepEqual(result.capturedOwners, fixture.owners, fixture.name);
    assert.equal(result.allocatedAmount, result.capturedAmount, fixture.name);
    assert.equal(result.netCapturedAmount, result.capturedAmount, fixture.name);
    assert.equal(result.pspChargeOwner, "neo", fixture.name);
    assert.equal(result.neoNetRevenue, fixture.owners.neo - 300, fixture.name);
  }
});

test("holds merchant and creator allocations until completion and preserves PSP losses for Neo", () => {
  const held = allocation({
    subtotal: 10_000,
    creatorCommission: 1_000,
    serviceFee: 100,
    pspCharge: 300,
    releaseState: "held",
  });

  assert.deepEqual(held.held, { merchant: 9_000, creator: 1_000 });
  assert.deepEqual(held.eligible, { merchant: 0, creator: 0 });
  assert.equal(held.neoNetRevenue, -200);
  assert.deepEqual(held.executionBlockers, ["settlement_held"]);

  const releasable = allocation({
    subtotal: 10_000,
    creatorCommission: 1_000,
    serviceFee: 100,
    pspCharge: 300,
    releaseState: "releasable",
  });
  assert.deepEqual(releasable.held, { merchant: 0, creator: 0 });
  assert.deepEqual(releasable.eligible, { merchant: 9_000, creator: 1_000 });
});

test("requires explicit refund ownership and reverses the original allocation", () => {
  const original = allocation({
    subtotal: 10_000,
    deliveryFee: 1_500,
    serviceFee: 500,
    discount: 1_000,
    creatorCommission: 900,
    pspCharge: 300,
  });
  const fullRefund = allocation({
    subtotal: 10_000,
    deliveryFee: 1_500,
    serviceFee: 500,
    discount: 1_000,
    creatorCommission: 900,
    pspCharge: 300,
    refunds: fullRefundFor(original),
  });

  assert.equal(fullRefund.refundedAmount, original.capturedAmount);
  assert.deepEqual(fullRefund.netOwners, { merchant: 0, creator: 0, courier: 0, neo: 0 });
  assert.equal(fullRefund.netCapturedAmount, 0);
  assert.equal(fullRefund.neoNetRevenue, -300);

  const partialRefund = allocation({
    subtotal: 10_000,
    creatorCommission: 1_000,
    pspCharge: 200,
    refunds: { merchant: 2_000, creator: 200 },
  });
  assert.deepEqual(partialRefund.netOwners, { merchant: 7_000, creator: 800, courier: 0, neo: 0 });
  assert.equal(partialRefund.refundedAmount, 2_200);
});

test("uses integer minor-unit rounding and leaves the residual with merchant proceeds", () => {
  assert.equal(percentageOfMinorUnits(10_001, 333), 333);
  const rounded = allocation({ subtotal: 10_001, creatorCommission: percentageOfMinorUnits(10_001, 333), pspCharge: 0 });
  assert.deepEqual(rounded.capturedOwners, { merchant: 9_668, creator: 333, courier: 0, neo: 0 });
});

test("allows a zero-value allocation but rejects invalid, unowned, or unsupported values", () => {
  const zero = allocation({ subtotal: 0, pspCharge: 0 });
  assert.equal(zero.allocatedAmount, 0);
  assert.deepEqual(zero.capturedOwners, { merchant: 0, creator: 0, courier: 0, neo: 0 });

  assert.throws(() => allocation({ subtotal: -1 }), /non-negative integer/);
  assert.throws(() => allocation({ subtotal: 100, discount: 101 }), /discount cannot exceed/i);
  assert.throws(() => allocation({ subtotal: 100, creatorCommission: 101 }), /commission cannot exceed/i);
  assert.throws(() => allocation({ subtotal: 100, capturedAmount: 99 }), /captured amount does not match/i);
  assert.throws(() => allocation({ subtotal: 100, taxAmount: 1 }), /Tax allocation is unsupported/);
  assert.throws(() => allocation({ subtotal: 100, refunds: { merchant: 101 } }), /refund reversal exceeds/i);
  assert.throws(() => allocation({ subtotal: 100, policyVersion: undefined }), /policy version is required/i);
  assert.throws(() => allocation({ subtotal: 100, policyVersion: "missing" }), /Unsupported settlement policy/);
  assert.throws(() => percentageOfMinorUnits(100, 10_001), /cannot exceed 10000/);
});

test("payout execution fails closed without policy, allocation, fee evidence, release, or provider limits", () => {
  const eligible = allocation({ subtotal: 10_000, pspCharge: 200, releaseState: "releasable" });
  const valid = {
    policyVersion: ACTIVE_SETTLEMENT_POLICY_VERSION,
    allocation: eligible,
    recipientType: "merchant" as const,
    amount: 10_000,
    providerMinimum: 100,
    providerMaximum: 100_000,
  };
  assert.doesNotThrow(() => assertPayoutExecutionAllowed(valid));

  assert.throws(() => assertPayoutExecutionAllowed({ ...valid, policyVersion: undefined }), /policy version is required/i);
  assert.throws(() => assertPayoutExecutionAllowed({ ...valid, allocation: undefined }), /allocation is required/i);
  assert.throws(
    () => assertPayoutExecutionAllowed({ ...valid, allocation: allocation({ subtotal: 10_000, releaseState: "releasable" }) }),
    /missing_psp_charge/,
  );
  assert.throws(
    () => assertPayoutExecutionAllowed({ ...valid, allocation: allocation({ subtotal: 10_000, pspCharge: 200, releaseState: "held" }) }),
    /settlement_held/,
  );
  assert.throws(() => assertPayoutExecutionAllowed({ ...valid, amount: 9_999 }), /does not match the eligible/i);
  assert.throws(() => assertPayoutExecutionAllowed({ ...valid, providerMinimum: undefined }), /provider payout limits are required/i);
  assert.throws(() => assertPayoutExecutionAllowed({ ...valid, providerMaximum: 9_000 }), /outside the reviewed provider limits/i);
  assert.throws(() => assertPayoutExecutionAllowed({ ...valid, amount: 0 }), /greater than zero|does not match the eligible/i);
});

test("keeps the approved policy immutable and includes its version in audit snapshots", () => {
  assert.equal(getSettlementPolicy(ACTIVE_SETTLEMENT_POLICY_VERSION), PLATFORM_COLLECTED_NGN_V1);
  assert.equal(Object.isFrozen(PLATFORM_COLLECTED_NGN_V1), true);
  const snapshot = settlementAllocationAuditSnapshot(allocation({ subtotal: 10_000 }));
  assert.equal(snapshot.policyVersion, ACTIVE_SETTLEMENT_POLICY_VERSION);
  assert.equal(snapshot.fundsFlowModel, "platform_collected");
  assert.deepEqual(snapshot.executionBlockers, ["missing_psp_charge", "settlement_held"]);
});

function allocation(overrides: {
  subtotal?: number;
  deliveryFee?: number;
  serviceFee?: number;
  discount?: number;
  capturedAmount?: number;
  creatorCommission?: number;
  pspCharge?: number;
  taxAmount?: number;
  releaseState?: "held" | "releasable";
  refunds?: Parameters<typeof allocateSettlement>[0]["refunds"];
  policyVersion?: string;
} = {}): SettlementAllocation {
  const subtotal = overrides.subtotal ?? 0;
  const deliveryFee = overrides.deliveryFee ?? 0;
  const serviceFee = overrides.serviceFee ?? 0;
  const discount = overrides.discount ?? 0;
  const total = subtotal + deliveryFee + serviceFee - discount;

  return allocateSettlement({
    policyVersion: Object.hasOwn(overrides, "policyVersion") ? overrides.policyVersion : ACTIVE_SETTLEMENT_POLICY_VERSION,
    order: { subtotal, deliveryFee, serviceFee, discount, total, currency: "NGN" },
    capturedAmount: overrides.capturedAmount ?? total,
    creatorCommission: overrides.creatorCommission ?? 0,
    pspCharge: overrides.pspCharge,
    taxAmount: overrides.taxAmount ?? 0,
    releaseState: overrides.releaseState ?? "held",
    refunds: overrides.refunds,
  });
}
