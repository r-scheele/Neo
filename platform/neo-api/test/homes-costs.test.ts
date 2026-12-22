import assert from "node:assert/strict";
import test from "node:test";
import { homesCostBreakdown, homesCostDescription } from "../src/homes/homes-costs";
import { extractHomesFollowUpDemandCriteria } from "../src/homes/homes-language";

test("Homes intake separates stated caps without inventing rent from move timing", () => {
  const now = "2026-08-03T12:00:00.000Z";
  const criteria = extractHomesFollowUpDemandCriteria("I need a two-bedroom flat in Gwarinpa, annual rent under ₦3m, total upfront ₦4m, immediately", now).criteria;
  assert.deepEqual(criteria, { apartmentType: "two-bedroom flat", areaLabel: "Gwarinpa", maxRentMinorUnits: 300_000_000, maxRentPeriod: "annual", maxUpfrontMinorUnits: 400_000_000, moveInStart: "2026-08-03" });
  assert.deepEqual(extractHomesFollowUpDemandCriteria("Rent ₦3m annual with ₦4m total upfront", now).criteria,
    { maxRentMinorUnits: 300_000_000, maxRentPeriod: "annual", maxUpfrontMinorUnits: 400_000_000 });
  assert.deepEqual(extractHomesFollowUpDemandCriteria("I need a two-bedroom flat in Gwarinpa with annual rent under ₦3m. My entire budget is ₦4m, immediately", now).criteria,
    { apartmentType: "two-bedroom flat", areaLabel: "Gwarinpa", maxRentMinorUnits: 300_000_000, maxRentPeriod: "annual", maxUpfrontMinorUnits: 400_000_000, moveInStart: "2026-08-03" });
  const unbound = extractHomesFollowUpDemandCriteria("Rent ₦3m annual ₦4m total upfront", now);
  assert.equal(unbound.criteria.maxRentMinorUnits, undefined);
  assert.equal(unbound.criteria.maxUpfrontMinorUnits, undefined);
  assert.equal(unbound.criteria.unresolvedBudgetMinorUnits, undefined);
  assert.match(String(unbound.budgetNeedsClarification), /₦3,000,000 or ₦4,000,000/);
  for (const timing of ["this month", "within one month"]) {
    const ambiguous = extractHomesFollowUpDemandCriteria(`I need a flat in Jabi, budget ₦3m, ${timing}`, now);
    assert.equal(ambiguous.criteria.maxRentPeriod, undefined);
    assert.equal(ambiguous.criteria.unresolvedBudgetMinorUnits, 300_000_000);
  }
  assert.equal(extractHomesFollowUpDemandCriteria("I need a two-bedroom flat in Gwarinpa, my entire budget is ₦3m, immediately", now).criteria.areaLabel, "Gwarinpa");
  assert.equal(extractHomesFollowUpDemandCriteria("I need a flat in Asokoro Extension, Abuja, annual rent under ₦3,000,000, immediately", now).criteria.areaLabel, "Asokoro Extension, Abuja");
  const entire = extractHomesFollowUpDemandCriteria("My entire budget is ₦3m", now).criteria;
  assert.deepEqual(entire, { maxUpfrontMinorUnits: 300_000_000 });
  assert.deepEqual(extractHomesFollowUpDemandCriteria("I need a studio in Wuse, my entire budget is #2m", now).criteria,
    { apartmentType: "studio", areaLabel: "Wuse", maxUpfrontMinorUnits: 200_000_000 });
  assert.deepEqual(extractHomesFollowUpDemandCriteria("listing #123", now, { allowBareBudget: true }).criteria, {});
});

test("Homes Total package counts every rent period and refundable deposits while exposing unknowns", () => {
  const listing = { rentMinorUnits: 250_000_000, rentPeriod: "annual" as const, rentPeriodsDueUpfront: 2, feesConfirmed: true };
  const deposit = { label: "Deposit", amountMinorUnits: 20_000_000, cadence: "one_time" as const, dueTiming: "upfront" as const, refundable: true, sourceEventId: "fee-source" };
  const cost = homesCostBreakdown(listing, [deposit]);
  assert.equal(cost.knownUpfrontMinorUnits, 520_000_000);
  assert.equal(cost.complete, true);
  const description=homesCostDescription(cost);
  assert.match(description,/Rent is ₦5,000,000 for 2 years/);
  assert.match(description,/Deposit: ₦200,000.*one-time charge; included in Total package.*refundable/s);
  assert.match(description,/Total package: ₦5,200,000/);
  assert.equal(cost.annualRentPlusFeesMinorUnits, 270_000_000);
  assert.doesNotMatch(description,/Costs are supplier-reported:|Rent due upfront:|Unknowns:|Normalized annual/);
  assert.match(cost.lines.join("\n"), /Deposit.*refundable/);
  assert.equal(homesCostBreakdown({ ...listing, rentPeriodsDueUpfront: 0 }, [deposit]).complete, false);
  assert.equal(homesCostBreakdown({ ...listing, feesConfirmed: false }, []).complete, false);
  assert.equal(homesCostBreakdown(listing, [{ ...deposit, dueTiming: "unknown" }]).complete, false);
  assert.equal(homesCostBreakdown(listing, [{ ...deposit, cadence: "unknown" }]).complete, false);
  const recurring = { ...deposit, cadence: "monthly" as const };
  const uncertain=homesCostDescription(homesCostBreakdown({...listing,feesConfirmed:false},[{...recurring,refundable:undefined,dueTiming:'unknown'}]));
  assert.match(uncertain,/charged each month; payment timing not yet confirmed/);assert.match(uncertain,/don't yet know if it's refundable/);assert.match(uncertain,/Total package not confirmed.*Deposit due time.*other mandatory fees/s);
  assert.match(homesCostDescription(homesCostBreakdown(listing,[{...recurring,periodsDueUpfront:3,refundable:false}])),/Payment covers 3 periods/);
  assert.equal(homesCostBreakdown(listing, [recurring]).complete, false);
  assert.equal(homesCostBreakdown(listing, [{ ...recurring, periodsDueUpfront: 3 }]).knownUpfrontMinorUnits, 560_000_000);
  assert.throws(() => homesCostBreakdown({ ...listing, rentMinorUnits: Number.MAX_SAFE_INTEGER }, []), /safe minor units/);
});
