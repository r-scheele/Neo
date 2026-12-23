import assert from "node:assert/strict";
import test from "node:test";
import { parseNigerianPriceConstraint } from "../src/commerce/commerce-language";
import { scanLocalValues } from "../src/shared/local-values";
import { isFeeCompletion, parseRent, readListingFees } from "../../../whatsapp/neo-homes/src/homes-conversation";
import { extractHomesFollowUpDemandCriteria } from "../src/homes/homes-language";

// Baseline literals captured from programme/neo-core at 6f107a58.
// A third value supplies the new expectation and the reason for the change.
const feeNames = ["Service charge", "Agency fee", "agency", "Legal fee", "Caution fee", "caution deposit"];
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
  ["annual rent around ₦2.5m", [250000000, null, null, null, null], [[null, null, null, "Is ₦2,500,000 a year your limit? Reply yes, or send your limit, for example ₦2m a year.", 250000000], "Confirm approximate amount first"]],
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
    const { criteria, moveDateNeedsClarification, budgetQuestion } =
      extractHomesFollowUpDemandCriteria(message, "2026-12-31T22:30:00Z");
    assert.deepEqual([
      criteria.maxRentMinorUnits ?? null, criteria.maxUpfrontMinorUnits ?? null,
      criteria.moveInStart ?? null, moveDateNeedsClarification ?? budgetQuestion ?? null,
      criteria.unresolvedBudgetMinorUnits ?? null,
    ], change?.[0] ?? before, change?.[1] ? `${message} (${change[1]})` : message);
  }
});

const reviewCommerce: Comparison[] = [
  ["₦10-20k",[10000,20000]],
  ["₦10 to 20k",[10000,20000]],
  ["#10-20k",[10000,20000]],
  ["₦2-3m",[2000000,3000000]],
  ["₦1000 to 5000",[1000,5000]],
  ["₦5000 to 8000 shoes",[5000,8000]],
  ["₦15000 - 20000 gown",[15000,20000]],
  ["#5000-8000",[5000,8000]],
  ["1000 to ₦5000",[1000,5000]],
  ["budget ₦20000-25000",[20000,25000]],
  ["size between 40 and 42 under 25k",[null,25000]],
  ["kids aged between 3 and 5 under 10k",[null,10000]],
  ["tv between 32 and 43 inches under 200k",[null,200000]],
  ["between 5 and 10 pieces, max 20k",[null,20000]],
  ["party between 20 and 30 people, budget 100k",[null,100000]],
  ["under 20k/2 pieces",[null,20000]],
  ["under 5000/3 yards",[null,5000]],
  ["max 20k-08031234567",[null,20000]],
  ["max 5000-7000",[null,5000],[[5000,7000],"Keep both stated endpoints"]],
  ["budget 20000-25000",[null,20000],[[20000,25000],"Keep both stated endpoints"]],
  ["max 15k and min 20k",[20000,null],[[null,null],"Refuse contradictory bounds"]],
  ["under ₦08031234567",[null,8031234567],[[null,null],"A label cannot turn a phone into a price"]],
  ["budget 2348031234567",[null,null]],
];

const reviewHomes: Comparison[] = [
  ["budget - ₦2m yearly",[200000000,null,null,false]],
  ["rent - 2m yearly",[null,null,null,false],[[200000000,null,null,false],"Keep one clear rent amount"]],
  ["- 2m yearly",[null,null,null,false],[[200000000,null,null,false],"Keep one clear rent amount"]],
  ["Budget - ₦2m yearly\n",[200000000,null,null,false]],
  ["N2m yearly",[null,null,null,false],[[200000000,null,null,false],"Keep one clear rent amount"]],
  ["N500k per year",[null,null,null,false],[[50000000,null,null,false],"Keep one clear rent amount"]],
  ["N2,000,000 yearly",[null,null,null,false],[[200000000,null,null,false],"Keep one clear rent amount"]],
  ["2m yearly call me 08031234567",[null,null,null,false],[[200000000,null,null,false],"Keep one clear rent amount"]],
  ["2m yearly for 2 people",[null,null,null,false],[[200000000,null,null,false],"Keep one clear rent amount"]],
  ["2m yearly from 2027",[null,null,null,false],[[200000000,null,null,false],"Keep one clear rent amount"]],
  ["max 2 people, annual rent under ₦2m",[200000000,null,null,true],[[200000000,null,null,false],"Keep one clear rent amount"]],
  ["2m yearly and 200k agency",[null,null,null,false],[[200000000,null,null,false],"Keep rent separate from the named agency fee"]],
  ["₦2m/₦3m yearly",[null,null,null,true]],
  ["07112345678 yearly",[null,null,null,false],[[null,null,null,true],"Say that no amount was found"]],
  ["07212345678 yearly",[null,null,null,false],[[null,null,null,true],"Say that no amount was found"]],
  ["₦08031234567 yearly",[803123456700,null,null,false],[[null,null,null,true],"Ignore phone-like digits and say so"]],
  ["2027-01-15.",[null,"2027-01-15",null,false]],
  ["from 2027-01-15.",[null,"2027-01-15",null,false]],
  ["2027-01-15/2027-02-01",[null,"2027-01-15","2027-02-01",false]],
  ["15/01/2027-20/01/2027",[null,null,null,false],[[null,"2027-01-15","2027-01-20",false],"Preserve the entire calendar value"]],
  ["I viewed a flat on Monday, I need a studio in Yaba, annual rent under ₦2m",[200000000,null,null,false]],
  ["available, inspection on Saturday",[null,null,null,false]],
  ["from Saturday 9th January",[null,null,null,false],[[null,null,null,true],"Ask on ambiguity"]],
  ["I called you on Tuesday about a flat",[null,null,null,false]],
  ["call me by Friday about a flat",[null,null,null,false]],
  ["reference NEO-2026-150k yearly",[null,null,null,false],[[null,null,null,true],"Say that no amount was found"]],
];

test("round two review phrases preserve their full price, rent or date", () => {
  for (const [message, baseline, change] of reviewCommerce) {
    const price = parseNigerianPriceConstraint(message);
    assert.deepEqual([price?.minimumPriceNaira ?? null, price?.maximumPriceNaira ?? null], change?.[0] ?? baseline, message);
  }
  for (const [message, baseline, change] of reviewHomes) {
    const { criteria, budgetQuestion, moveDateNeedsClarification } =
      extractHomesFollowUpDemandCriteria(message, "2026-12-31T22:30:00Z", { allowBareBudget: true });
    assert.deepEqual([criteria.maxRentMinorUnits ?? null, criteria.moveInStart ?? null, criteria.moveInEnd ?? null,
      !!(budgetQuestion || moveDateNeedsClarification)], change?.[0] ?? baseline, message);
  }
});

test("2700 deterministic combinations keep a clear amount and ignore unlabelled small quantities", () => {
  const labels = ["₦", "NGN", "N", "#", ""];
  const spellings = [["2m", 200000000], ["1.5 million", 150000000], ["3,200,000", 320000000], ["750k", 75000000], ["2.5mil", 250000000], ["650 thousand", 65000000]] as const;
  const separators = [" ", " - ", ": "];
  const periods = ["yearly", "annual rent"];
  const neighbours = ["", ", call 07112345678", ", available from 2027-01-15", " for 2 people", " for 3 bedrooms", ", at least 2 bathrooms", ", near 3 parks", ", January 2027"];
  let checked = 0;
  for (const label of labels) for (const [spelling, expected] of spellings) for (const separator of separators)
    for (const period of periods) for (const nearby of neighbours) {
      const amount = label ? label + spelling : spelling + " naira";
      const budget = `budget${separator}${amount} ${period}`;
      const before = nearby.replace(/^(?:,\s*| for )/, "");
      for (const message of before ? [`${budget}${nearby}.`, `${before}, ${budget}.`] : [`${budget}.`]) {
        const capture = extractHomesFollowUpDemandCriteria(message, "2026-12-31T22:30:00Z", { allowBareBudget: true });
        assert.equal(capture.criteria.maxRentMinorUnits, expected, message);
        assert.equal(capture.budgetQuestion, undefined, message);
        assert.equal(parseNigerianPriceConstraint(`rice under 2${nearby}`), undefined, nearby);
        assert.equal(extractHomesFollowUpDemandCriteria(`budget 2 ${period}${nearby}`, "2026-12-31T22:30:00Z",
          { allowBareBudget: true }).criteria.maxRentMinorUnits, undefined, nearby);
        checked++;
      }
    }
  assert.equal(checked, 2700);
});

test("round three review messages have positive money evidence and preserve intentional ambiguity", () => {
  const home = [
    ["3 bedroom flat in Yaba, at least 2 bathrooms, budget 4m yearly", 400000000],
    ["I have 2 children, need a flat in Yaba, budget 2m yearly, next month", 200000000],
    ["not more than 30 minutes from Ikeja, budget 2m yearly", 200000000],
    ["i work from 9 to 5, budget 2m yearly", 200000000],
    ["3 bedroom flat in Yaba with at least 2 bathrooms", undefined],
    ["2m yearly, February 2027", 200000000],
    ["2m yearly, move in January 2027", 200000000],
    ["2m yearly from January 2027", 200000000],
    ["2mil yearly", 200000000], ["2 mil per year", 200000000],
    ["2.5 mil a year", 250000000], ["budget 3 mil yearly", 300000000], ["budget3m yearly", 300000000],
    ["08031234567 2m yearly", 200000000], ["2000000 08031234567 yearly", 200000000],
    ["nothing above ₦2m yearly", 200000000], ["not above 2m yearly", 200000000],
    ["rent not above ₦3m yearly", 300000000], ["not over 2m yearly", 200000000],
    ["not exceeding 2m yearly", 200000000], ["not more than 2m yearly", 200000000],
    ["no more than 2m yearly", 200000000],
  ] as const;
  const capture = (message: string) => extractHomesFollowUpDemandCriteria(message, "2026-12-20T12:00:00Z", { allowBareBudget: true });
  for (const [message, amount] of home) {
    const result = capture(message);
    assert.equal(result.criteria.maxRentMinorUnits, amount, message);
    assert.equal(result.budgetQuestion, undefined, message);
  }
  for (const [message, low, high] of [
    ["1.5-2m yearly", "₦1,500,000", "₦2,000,000"], ["1 to 2m yearly", "₦1,000,000", "₦2,000,000"],
    ["500-600k yearly", "₦500,000", "₦600,000"], ["1.5m to 2m yearly", "₦1,500,000", "₦2,000,000"],
  ]) {
    const result = capture(message!);
    assert.equal(result.criteria.maxRentMinorUnits, undefined, message);
    assert.ok(String(result.budgetQuestion).includes(`${low} or ${high}`), message);
  }
  for (const message of ["above 1m yearly", "not below 1m yearly", "no less than 1m yearly", "more than 1m yearly"]) {
    assert.equal(capture(message).criteria.maxRentMinorUnits, undefined, message);
    assert.match(capture(message).budgetQuestion ?? "", /₦1,000,000 a year sounds like a minimum/, message);
  }
  assert.equal(capture("200000").criteria.unresolvedBudgetMinorUnits, 20000000);
  assert.equal(capture("annual rent ₦3m and ₦4m total upfront").criteria.maxUpfrontMinorUnits, 400000000);
  assert.equal(scanLocalValues("annual rent ₦3m and ₦4m total upfront").amounts.some(amount => amount.range), false);
  for (const [message, min, max] of [
    ["not above 20k", null, 20000], ["not more than 20k", null, 20000], ["no more than 20k", null, 20000],
    ["above 20k", 20000, null], ["not less than 20k", 20000, null], ["more than 20k", 20000, null],
    ["btw 5k and 10k", 5000, 10000], ["btwn 5k and 10k", 5000, 10000], ["within 15k and 20k", 15000, 20000],
    ["5k and 10k perfume", 5000, 10000], ["shoes under20k", null, 20000], ["max20k bag", null, 20000],
    ["budget20k phone", null, 20000], ["under 500 rice", null, 500], ["budget 72000-85000", 72000, 85000],
  ] as const) {
    const price = parseNigerianPriceConstraint(message);
    assert.deepEqual([price?.minimumPriceNaira ?? null, price?.maximumPriceNaira ?? null], [min, max], message);
  }
});

test("round four everyday messages retain the intended bounds or ask about both amounts", () => {
  const date = "2026-12-20T12:00:00Z";
  const cases = [
    ["search", "i have 20000 i need shoes", [null, 20000]],
    ["search", "i have 15,000", [null, 15000]],
    ["search", "i get 5000 for food", [null, 5000]],
    ["search", "I have 50000 to buy phone", [null, 50000]],
    ["search", "I have 3 phones", [null, null]],
    ["search", "under 99", [null, null]],
    ["search", "under 100", [null, 100]],
    ["search", "shoes, it shouldnt be more than 20k", [null, 20000]],
    ["search", "i no get more than 20k, i need shoes", [null, 20000]],
    ["search", "shoes, i cant pay more than 20k", [null, 20000]],
    ["search", "shoes for more than 100 people under 20k", [null, 20000]],
    ["search", "shoes more than 15k but less than 40k", [15000, 40000]],
    ["search", "can't go above 20k", [null, 20000]],
    ["search", "I don't have more than 20k", [null, 20000]],
    ["search", "won't cost more than 20k", [null, 20000]],
    ["search", "can't afford more than 20k", [null, 20000]],
    ["search", "isn't more than 20k", [null, 20000]],
    ["search", "nothing more than 20k", [null, 20000]],
    ["search", "between like 15k and 40k", [15000, 40000]],
    ["search", "between about 20k and 25k", [20000, 25000]],
    ["search", "around 20k and 25k", [20000, 25000]],
    ["reply", "annual rent is 2000000", [200000000, "annual"]],
    ["reply", "annual rent of 2000000", [200000000, "annual"]],
    ["reply", "2,000,000, annual", [200000000, "annual"]],
    ["reply", "2000000 (annual)", [200000000, "annual"]],
    ["reply", "2000000 for a year", [200000000, "annual"]],
    ["reply", "monthly 80000", [8000000, "monthly"]],
    ["reply", "50000 every month", [5000000, "monthly"]],
    ["reply", "2 milion yearly", [200000000, "annual"]],
    ["reply", "2 millon yearly", [200000000, "annual"]],
    ["reply", "2 mln yearly", [200000000, "annual"]],
    ["reply", "i can't pay more than 2m yearly", [200000000, "annual"]],
    ["reply", "i don't have more than 2m yearly", [200000000, "annual"]],
    ["reply", "it shouldnt be more than 2m yearly", [200000000, "annual"]],
    ["reply", "2m yearly 1 year upfront", [200000000, "annual"]],
    ["reply", "2m yearly for 2 years upfront", [200000000, "annual"]],
    ["reply", "2m a year paid upfront", [200000000, "annual"]],
    ["reply", "2m yearly, 2 years upfront", [200000000, "annual"]],
    ["opening", "my current rent is 700k, budget 1m yearly", [100000000, "annual"]],
    ["opening", "budget 1m yearly, agency 100k", [100000000, "annual"]],
    ["opening", "budget 1m yearly, i earn 300k", [100000000, "annual"]],
    ["opening", "I need a 2 bedroom flat in Yaba, 500m from bus stop, budget 2m yearly", [200000000, "annual"]],
    ["opening", "I need a 3 bedroom flat in Yaba, 200m from the road", [null, null]],
    ["opening", "3 bedroom flat in Yaba, 1 year old", [null, null]],
  ] as const;
  for (const [caller, message, expected] of cases) {
    if (caller === "search") {
      const price = parseNigerianPriceConstraint(message);
      assert.deepEqual([price?.minimumPriceNaira ?? null, price?.maximumPriceNaira ?? null], expected, message);
    } else {
      const result = extractHomesFollowUpDemandCriteria(message, date, { allowBareBudget: caller === "reply" });
      assert.deepEqual([result.criteria.maxRentMinorUnits ?? null, result.criteria.maxRentPeriod ?? null], expected, message);
      assert.equal(result.criteria.unresolvedBudgetMinorUnits, undefined, message);
      assert.equal(result.budgetQuestion, undefined, message);
    }
  }
  for (const [message, choices] of [
    ["between 1500000 and 2000000 yearly", "₦1,500,000 or ₦2,000,000"],
    ["800000 or 1000000 yearly", "₦800,000 or ₦1,000,000"],
  ]) {
    const result = extractHomesFollowUpDemandCriteria(message!, date, { allowBareBudget: true });
    assert.equal(result.criteria.maxRentMinorUnits, undefined);
    assert.ok(String(result.budgetQuestion).includes(choices!), message);
  }
  assert.equal(extractHomesFollowUpDemandCriteria("4000000 total package", date, { allowBareBudget: true }).criteria.maxUpfrontMinorUnits, 400000000);
  for (const [message, expected] of [["1st february", "2027-02-01"], ["15 January 2027", "2027-01-15"]]) {
    assert.equal(extractHomesFollowUpDemandCriteria(message!, date).criteria.moveInStart, expected);
  }
  assert.deepEqual(scanLocalValues("January 2027 monthly").amounts, []);
  assert.deepEqual(scanLocalValues("3 monthly").amounts, []);
});

test("round five everyday messages distinguish spending limits, listing amounts and fee replies", () => {
  for (const message of ["NO", "None at all", "No fees here.", "No other fees!", "No more charges.", "That's all.", "Done!", "Nothing else.", "No fees thanks."]) {
    assert.equal(isFeeCompletion(message), true, message);
  }
  for (const message of ["Thank you!", "Ok noted", "Can I pay the service fee later?", "How do I add photos?"]) {
    assert.equal(readListingFees(message, feeNames), undefined, message);
  }
  assert.equal(readListingFees("Agency price is 250k upfront", feeNames)?.fees[0]?.amountMinorUnits, 25_000_000);
  assert.equal(readListingFees("Service charge 0.", feeNames)?.fees[0]?.amountMinorUnits, 0);
  assert.deepEqual(readListingFees("Legal 2001", feeNames), { fees: [], unread: [{ label: "Legal" }] });
  assert.equal(readListingFees("Legal ₦2001", feeNames)?.fees[0]?.amountMinorUnits, 200_100);
  for (const [message, amount] of [
    ["asking price is 900k yearly", 90_000_000],
    ["last price na 400k annual", 40_000_000],
    ["65,000naira monthly", 6_500_000],
    ["3.1 miliion per year", 310_000_000],
    ["asking under 900k yearly", undefined],
  ] as const) assert.equal(parseRent(message)?.rentMinorUnits, amount, message);
  for (const allowBareBudget of [false, true]) {
    for (const [message, amount] of [
      ["I earn 450k a month", undefined],
      ["My present rent is 900k per year", undefined],
      ["I set aside 200k monthly", undefined],
      ["Service charge under 70k annually", undefined],
      ["My landlord charges 600k annual", undefined],
      ["within 90m radius of the school", undefined],
      ["Salary 350k monthly, budget 850k yearly", 85_000_000],
      ["Agency fee max 80k; my budget is 930k yearly", 93_000_000],
      ["I earn 420k monthly but have no budget yet", undefined],
      ["I earn 420k monthly but my budget is 880k yearly", 88_000_000],
      ["My salary is 380k monthly, but I haven't set a budget", undefined],
      ["I am paying 750k yearly now but I can afford 1.2m a year", 120_000_000],
    ] as const) {
      const result = extractHomesFollowUpDemandCriteria(message, "2026-12-22T12:00:00Z", { allowBareBudget });
      assert.equal(result.criteria.maxRentMinorUnits, amount, message);
      if (amount) assert.equal(result.criteria.unresolvedBudgetMinorUnits, undefined, message);
      // Money that is not clearly the limit is only ever asked about.
      else if (result.criteria.unresolvedBudgetMinorUnits) assert.match(result.budgetQuestion ?? "", /^Is ₦[\d,]+ a (?:month|year) your limit\?/, message);
    }
  }
  const unresolved = { allowBareBudget: true, pendingBudget: { minorUnits: 88_000_000 } };
  const noBudget = extractHomesFollowUpDemandCriteria("I earn 420k monthly but have no budget yet", "2026-12-22T12:00:00Z", unresolved);
  assert.equal(noBudget.criteria.maxRentMinorUnits, undefined);
  const budgetMeaning = extractHomesFollowUpDemandCriteria("I earn 420k monthly but my earlier figure is the annual rent limit", "2026-12-22T12:00:00Z", unresolved);
  assert.equal(budgetMeaning.criteria.maxRentPeriod, "annual");
  for (const [message, minimum, maximum] of [
    ["No replicas please I need the jacket above 30k", 30000, undefined],
    ["I don't mind paying above 18k", 18000, undefined],
    ["No problem with clothes above 13k", 13000, undefined],
    ["I no get more than 17k", undefined, 17000],
    ["I don't want anything above 24k", undefined, 24000],
    ["min 15000 max 40000 for the shoes", 15000, 40000],
    ["at least 11k at most 19k", 11000, 19000],
    ["Original pieces from 1995 to 2007", undefined, undefined],
  ] as const) {
    const result = parseNigerianPriceConstraint(message);
    assert.deepEqual([result?.minimumPriceNaira, result?.maximumPriceNaira], [minimum, maximum], message);
  }
});
