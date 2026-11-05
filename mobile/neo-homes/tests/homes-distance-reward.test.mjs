import assert from "node:assert/strict";
import test from "node:test";

import { moverThankYouDisclosureV1Schema, moverThankYouStatusV1Schema } from "../src/features/homes/distance-reward/contracts.ts";

const disclosure = {
  schemaVersion: "homes-mover-thank-you-v1", notice: "No Neo agent fee applies to this mover-listed apartment.", sandbox: true,
  policyVersion: "sandbox-fixture-v1", listingId: "listing-fixture", listingVersion: 1, matchId: "match-fixture", publicApartmentLabel: "Fictional apartment, Jabi, Abuja",
  neoAgentFeeMinorUnits: 0, thankYouMinorUnits: 100000, currency: "NGN", recipient: "The verified person moving out",
  due: "After both confirmations", ifNoHandover: "No thank-you is due", outsideTotalPackage: true, paymentAmountMinorUnits: 100000, thirdPartyFeesNotice: "Other disclosed fees remain separate.",
};
test("the thank-you contract refuses changed amounts, unsupported versions and inclusion in Total package", () => {
  assert.equal(moverThankYouDisclosureV1Schema.parse(disclosure).thankYouMinorUnits,100000);
  for (const change of [{paymentAmountMinorUnits:100001},{outsideTotalPackage:false},{neoAgentFeeMinorUnits:1},{schemaVersion:"unrecognised-v2"},{thankYouMinorUnits:0.5},{currency:"USD"}]) {
    assert.equal(moverThankYouDisclosureV1Schema.safeParse({...disclosure,...change}).success,false);
  }
});
test("payment status stays bound to the displayed apartment, accepted amount and disabled production gates", () => {
  const status = { schemaVersion:"homes-mover-thank-you-status-v1", rewardId:"reward-fixture", listingId:disclosure.listingId, matchId:disclosure.matchId,
    viewer:"seeker", disclosure, disclosureDigest:"fixture-digest", accepted:true, seekerConfirmedHandover:true, outgoingOccupantConfirmedHandover:true,
    seekerState:"ready_to_pay", moverState:"waiting_for_payment", explanation:"Sandbox only", canPay:true, canConfirmHandover:false,
    paymentAmountMinorUnits:100000, outsideTotalPackage:true, productionPaymentEnabled:false, productionPayoutEnabled:false };
  assert.equal(moverThankYouStatusV1Schema.safeParse(status).success,true);
  for (const change of [{listingId:"another-apartment"},{matchId:"another-match"},{paymentAmountMinorUnits:100001},{productionPaymentEnabled:true},{productionPayoutEnabled:true}]) {
    assert.equal(moverThankYouStatusV1Schema.safeParse({...status,...change}).success,false);
  }
});
