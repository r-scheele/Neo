import assert from "node:assert/strict";
import test from "node:test";
import { parseNigerianPriceConstraint } from "../src/commerce/commerce-language";
import { extractHomesFollowUpDemandCriteria } from "../src/homes/homes-language";

// Baseline literals captured from programme/neo-core at 6f107a58.
// A third value supplies the new expectation and the reason for the change.
type Comparison = [message: string, before: unknown[], change?: [after: unknown[], reason: string]];

const commerce: Comparison[] = [
  ["wireless earbuds up to 23k", [null, 23000]],
  ["I want shoes under 20k.", [null, 20000]],
  ["under ₦5,000, black", [null, 5000]],
  ["between 10,000 and 20,000 naira", [10000, 20000]],
  ["from 5,000 to 10,000", [5000, 10000]],
  ["5,000 to 10,000", [5000, 10000]],
  ["10k to 25k", [10000, 25000]],
  ["between 10k and 25k", [10000, 25000]],
  ["10k-25k", [10000, 25000]],
  ["₦2m – ₦3m", [2000000, 3000000]],
  ["from 30k", [30000, null]],
  ["at least 50k", [50000, null]],
  ["over 20k", [20000, null]],
  ["max 1m", [null, 1000000]],
  ["minimum 25k", [25000, null]],
  ["below ₦4,500", [null, 4500]],
  ["not more than 120k", [null, 120000]],
  ["no less than 15k", [15000, null]],
  ["up to NGN5000", [null, 5000]],
  ["under NGN2m", [null, 2000000]],
  ["budget is #800k", [null, 800000]],
  ["rice under 500", [null, 500]],
  ["under 500 naira", [null, 500]],
  ["my budget is 40k", [null, 40000]],
  ["I get 30k", [null, 30000]],
  ["I have 3 phones", [null, 3], [[null, null], "Count of phones"]],
  ["over 18", [18, null], [[null, null], "Unlabelled small number"]],
  ["shoe size 30 to 40", [null, null]],
  ["black loafers size 42", [null, null]],
  ["max 15k and min 10k", [10000, null], [[10000, 15000], "Keep both bounds"]],
  ["min 10k and max 15k", [10000, null], [[10000, 15000], "Keep both bounds"]],
  ["under 20k/yard", [null, 20000]],
  ["under 20k-ish", [null, 20000]],
  ["from 08031234567", [8031234567, null], [[null, null], "Phone number"]],
  ["https://example.test/?budget=20k-40k", [20000, 40000], [[null, null], "A URL is opaque"]],
  ["under 20 kg", [null, 20], [[null, null], "Weight, not price"]],
  ["under ₦150,000.50", [null, 150001], [[null, null], "Whole-Naira search must not round a ceiling"]],
  ["between ₦5,000 and ₦10,000", [5000, 10000]],
  ["over NGN1000, please", [1000, null]],
  ["about delivery", [null, null]],
];

const homes: Comparison[] = [
  ["annual rent ₦3m and ₦4m total upfront", [300000000, 400000000, null, null, null]],
  ["₦3m annual rent and ₦4m total package", [300000000, 400000000, null, null, null]],
  ["annual rent under 2m and 3 bedrooms", [200000000, null, null, null, null]],
  ["annual rent up to ₦2m", [200000000, null, null, null, null]],
  ["annual rent under NGN2m", [200000000, null, null, null, null]],
  ["annual rent #2m", [200000000, null, null, null, null]],
  ["rent #800k yearly", [80000000, null, null, null, null]],
  ["annual rent ₦3m", [300000000, null, null, null, null]],
  ["rent ₦250k monthly", [25000000, null, null, null, null]],
  ["total upfront ₦3.5m", [null, 350000000, null, null, null]],
  ["annual rent ₦3m, total upfront ₦4m", [300000000, 400000000, null, null, null]],
  ["annual rent ₦4m with total upfront ₦5m", [400000000, 500000000, null, null, null]],
  ["monthly rent under 150k", [15000000, null, null, null, null]],
  ["annual rent ₦2,500,000.", [250000000, null, null, null, null]],
  ["annual rent ₦2,500,000, Wuse", [250000000, null, null, null, null]],
  ["annual rent around ₦2.5m", [250000000, null, null, null, null], [[null, null, null, "Is ₦2,500,000 your exact limit?", null], "Confirm approximate amount first"]],
  ["Today I saw a flat in Wuse, I need one like it", [null, null, null, null, null]],
  ["today", [null, null, null, null, null], [[null, null, "2026-12-31", null, null], "Explicit move-in answer"]],
  ["tomorrow", [null, null, null, null, null], [[null, null, "2027-01-01", null, null], "Relative move-in answer"]],
  ["move in next month", [null, null, "2027-01-01", null, null]],
  ["just looking", [null, null, "2026-12-31", null, null]],
  ["available from Friday", [null, null, null, null, null], [[null, null, "2027-01-01", null, null], "Use the local calendar"]],
  ["available from next Friday", [null, null, null, null, null], [[null, null, null, ["2027-01-01", "2027-01-08"], null], "Ask which Friday"]],
  ["availability 2027-01-02", [null, null, "2027-01-02", null, null]],
  ["moving by 02/01/2027", [null, null, null, null, null], [[null, null, "2027-01-02", null, null], "Day-first calendar syntax"]],
  ["immediately", [null, null, "2026-12-31", null, null]],
  ["I need a studio in Wuse", [null, null, null, null, null]],
];

test("67 Commerce and Homes messages preserve recorded baseline behavior or document an intended change", () => {
  for (const [message, before, change] of commerce) {
    const price = parseNigerianPriceConstraint(message);
    assert.deepEqual([price?.minimumPriceNaira ?? null, price?.maximumPriceNaira ?? null],
      change?.[0] ?? before, change?.[1] ? `${message} (${change[1]})` : message);
  }
  for (const [message, before, change] of homes) {
    const { criteria, moveDateNeedsClarification, budgetNeedsClarification } =
      extractHomesFollowUpDemandCriteria(message, "2026-12-31T22:30:00Z");
    assert.deepEqual([
      criteria.maxRentMinorUnits ?? null, criteria.maxUpfrontMinorUnits ?? null,
      criteria.moveInStart ?? null, moveDateNeedsClarification ?? budgetNeedsClarification ?? null,
      criteria.unresolvedBudgetMinorUnits ?? null,
    ], change?.[0] ?? before, change?.[1] ? `${message} (${change[1]})` : message);
  }
});
