import assert from "node:assert/strict";
import test from "node:test";
import { homesCostBreakdown, homesCostDescription } from "../src/homes/homes-costs";
import { extractHomesFollowUpDemandCriteria, readHomesDetails, readHomesSearchEdit, type HomesSearchEdit } from "../src/homes/homes-language";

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
  assert.match(String(unbound.budgetQuestion), /₦3,000,000 or ₦4,000,000/);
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

test("an area before a naira sign is read only when the whole message asks for one home in one named place", () => {
  const area = (request: string) => extractHomesFollowUpDemandCriteria(request, "2027-01-01T09:00:00Z").criteria.areaLabel;
  for (const [request, expected] of [
    ["Find me a one-bedroom apartment in Karsana for ₦3 million per year.", "Karsana"], ["I need a flat in Karsana, ₦3m per year", "Karsana"],
    ["abeg find me one bedroom flat in Karsana ₦3m per year", "Karsana"], ["Good morning Neo, I'm looking for a clean self-contain in Tanke for about ₦500k yearly, thanks", "Tanke"],
    ["I need a 2 bedroom flat in Wuse 2 for ₦4,000,000 a year", "Wuse 2"], ["a flat for rent in Lekki Phase 1 at ₦2m - ₦4m a year", "Lekki Phase 1"],
    ["a flat in Port Harcourt for ₦4m a year", "Port Harcourt"], ["I want a house in Ado-Ekiti with ₦2m per year", "Ado-Ekiti"], ["a flat in Ikeja GRA (₦3m per year)", "Ikeja GRA"],
    ["Good morning. Find me a flat in Karsana For ₦3M per year", "Karsana"], ["Flat in Karsana ₦3m", "Karsana"],
    // An area read another way is kept.
    ["a flat near Wuse Market, in Abuja for ₦3m per year", "Wuse Market"], ["a flat near Lekki, available in Feb, ₦3m per year", "Lekki"],
  ]) assert.equal(area(request!), expected, request);
  for (const request of [
    // Payment, refusals, questions and remarks about another home. A later message like these must leave a saved area alone.
    "I will pay in installments of ₦500k", "I have savings in GTBank ₦3m", "I live in Kubwa for ₦500k per year", "I cannot afford a flat in Lekki for ₦5m per year",
    "I no wan flat in Yaba for ₦500k per year", "I need a flat in Lekki for ₦5m, no", "the flat in Yaba for ₦2m is a scam", "The flat in Yaba for ₦2m per year was too small",
    "a flat in Lekki for ₦5m is too much", "a flat in Lekki for ₦5m? God forbid", "2 bedroom flat in Yaba for ₦2m is what my friend pays", "House in Kano for ₦3m belongs to my uncle",
    "I want a flat in Lekki for ₦5m but I can't afford it, keep Karsana", "I need a flat in Lekki for ₦5m per year someday, for now use Karsana", "I sold my flat in Kano for ₦3m",
    // More than one place or home.
    "I need a flat in Lagos, Abuja for ₦3m per year", "flat in Karsana, Gwarinpa, ₦3m per year", "a flat in Lagos or Abuja for ₦3m per year", "I need a flat in Karsana Or Lugbe for ₦3m per year",
    "I need a flat in Lagos or a flat in Abuja for ₦3m per year", "flat in Karsana for ₦2m or Kubwa for ₦3m per year", "2 bedroom flat in Ilorin for ₦500k per year, Tanke only",
    // Words that are not a name, or that run on into something else.
    "a flat in good condition for ₦3m per year", "a flat in Good Condition for ₦3m per year", "2 Bedroom Flat in Good Condition For ₦3m per year", "a flat in any area for ₦3m per year",
    "a flat in Feb for ₦3m per year", "a flat in Mid-March for ₦3m per year", "I need a flat in March 10 for ₦3m per year", "I need a flat around March 10 for ₦3m per year",
    "I need a flat around Christmas for ₦3m per year", "I need a flat in Lagos-Abuja for ₦3m per year", "a flat in Gated Estate for ₦3m per year",
    // Title case says nothing about names.
    "Find Me A Flat in Most ₦3m Per Year", "Flat In Between ₦2m - ₦3m Per Year", "2 Bedroom Flat in Karsana For ₦3m per year", "a flat in 2 weeks for ₦3m per year", "a flat in Karsana with parking ₦3m per year", "a flat in Karsana Parking ₦3m",
    "a flat in Karsana From ₦3m per year", "a flat in Karsana Price ₦3m", "a flat in Karsana Urgent ₦3m per year", "a flat in Karsana over ₦3m per year", "flat in Karsana wey go cost ₦3m per year",
    "2 bedroom flat in Lugbe Service Charge ₦300k", "a flat with built in wardrobe ₦3m per year",
  ]) assert.equal(area(request), undefined, request);
  const replacing = (request: string) => extractHomesFollowUpDemandCriteria(request, "2027-01-01T09:00:00Z", { areaKnown: true }).criteria.areaLabel;
  for (const request of ["I need a flat in Lekki for ₦5m per year", "abeg find me a flat in Lekki for ₦5m", "Looking for a flat in Lekki, ₦5m per year",
    "Can you find me a flat in Lekki for ₦5m per year?", "Could you please get me a flat in Lekki for ₦5m", "I now want a flat in Lekki for ₦5m per year", "Actually, I need a flat in Lekki for ₦5m per year", "I want to rent a flat in Lekki for ₦5m per year"]) assert.equal(replacing(request), "Lekki", request);
  for (const request of ["House in Kano for ₦3m", "House in Kano for ₦3m?", "Actually house in Kano for ₦3m", "Can you believe a flat in Yaba for ₦2m?", "I need a flat in Yaba for ₦2m?", "2 bedroom flat in Yaba for ₦2m per year", "₦5m per year", "my budget is now ₦5m per year"]) assert.equal(replacing(request), undefined, request);
});

test("a move-in date is never read as an area", () => {
  for (const request of ["Change my move-in date to 2027-05-10", "I want to move in March", "move in date May 2027"])
    assert.equal(extractHomesFollowUpDemandCriteria(request, "2027-01-01T09:00:00Z").criteria.areaLabel, undefined, request);
  assert.equal(extractHomesFollowUpDemandCriteria("I want to move in March, flat in Lekki", "2027-01-01T09:00:00Z").criteria.areaLabel, "Lekki");
});

test("the area, the preference, the home type and the budget come apart in any order", () => {
  const read = (body: string) => { const { areaLabel, preferences, apartmentType, maxRentMinorUnits, maxRentPeriod } = extractHomesFollowUpDemandCriteria(body, "2027-01-01T12:00:00Z").criteria; return [areaLabel, preferences, apartmentType, maxRentMinorUnits, maxRentPeriod]; };
  const ask = "I’m looking for a one-bedroom apartment in Karsana", budget = "My budget is ₦3 million per year.", home = "one-bedroom apartment";
  for (const [body, area, preference, type = home] of [
    [`${ask}, preferably in an estate. ${budget}`, "Karsana", "in an estate"],
    [`${ask} preferably in an estate. ${budget}`, "Karsana", "in an estate"],
    [`${ask}. Preferably in an estate. ${budget}`, "Karsana", "in an estate"],
    [`${ask} (preferably in an estate). ${budget}`, "Karsana", "in an estate"],
    [`${ask} - preferably in an estate. ${budget}`, "Karsana", "in an estate"],
    [`${ask}, ideally in an estate. ${budget}`, "Karsana", "in an estate"],
    [`${ask}, I'd prefer an estate. ${budget}`, "Karsana", "an estate"],
    [`${ask}, with preference for an estate. ${budget}`, "Karsana", "an estate"],
    [`${ask}, preferably in an estate, my budget is ₦3 million per year.`, "Karsana", "in an estate"],
    [`${ask}, preferably in an estate and my budget is ₦3m per year`, "Karsana", "in an estate"],
    [`${ask}, preferably in an estate, for ₦3m per year`, "Karsana", "in an estate"],
    [`${ask}, preferably in an estate with good water, budget ₦3m per year`, "Karsana", "in an estate with good water"],
    [`${ask}, Abuja, preferably in an estate. ${budget}`, "Karsana, Abuja", "in an estate"],
    [`I need a flat in Lekki Phase 1, Lagos, preferably with parking. ${budget}`, "Lekki Phase 1, Lagos", "with parking", "flat"],
    ["i need a flat in karsana preferably an estate. budget ₦3m per year", "karsana", "an estate", "flat"],
    ["I need a 2 bedroom flat, preferably in an estate, in Karsana. Budget ₦3m per year", "Karsana", "in an estate", "2 bedroom flat"],
    // “In an estate” describes the home. It is never the area.
    [`I need a flat in a serviced estate in Karsana. ${budget}`, "Karsana", undefined, "flat"],
    [`${ask}, in an estate. ${budget}`, "Karsana", undefined],
    [`I need a flat in a quiet area. ${budget}`, undefined, undefined, "flat"],
    [`${ask}, Abuja. ${budget}`, "Karsana, Abuja", undefined],
    [`${ask}. ${budget}`, "Karsana", undefined],
  ] as const) assert.deepEqual(read(body), [area, preference, type, 300_000_000, "annual"], body);
  const both = extractHomesFollowUpDemandCriteria(`${ask}, must have a borehole, preferably in an estate, budget ₦3m per year`, "2027-01-01T12:00:00Z").criteria;
  assert.deepEqual([both.areaLabel, both.hardRequirements, both.preferences, both.maxRentMinorUnits], ["Karsana", "a borehole", "in an estate", 300_000_000]);
  assert.equal(extractHomesFollowUpDemandCriteria(`${ask}, preferably close to a school. ${budget}`, "2027-01-01T12:00:00Z").criteria.preferences, "close to a school");
  // Money that is not a stated budget stays in the wish, so nothing the customer said is lost.
  // Only the budget phrase leaves the wish. Words after it and other amounts stay.
  const wishes = (body: string, context = {}) => { const { areaLabel, hardRequirements, preferences } = extractHomesFollowUpDemandCriteria(body, "2027-01-01T12:00:00Z", context).criteria; return [areaLabel, hardRequirements, preferences]; };
  for (const [body, hard, preference] of [
    ["must have a borehole, budget ₦3m per year, no shared compound", "a borehole, no shared compound", undefined],
    ["preferably in an estate, budget ₦3m per year, with a balcony and parking", undefined, "in an estate, with a balcony and parking"],
    ["must be tiled, max ₦3m per year, must have prepaid meter", "tiled, must have prepaid meter", undefined],
    ["preferably gated, ₦3m per year, close to the main road", undefined, "gated, close to the main road"],
    ["preferably in an estate (₦3m per year)", undefined, "in an estate"],
    ["preferably in an estate, rent should not exceed ₦3m per year", undefined, "in an estate"],
    ["must have caution fee under ₦200k. Budget ₦3m per year", "caution fee under ₦200k", undefined],
    ["must have service charge not more than ₦200k a year and parking. My budget is ₦3m per year", "service charge not more than ₦200k a year and parking", undefined],
    ["preferably with service charge below ₦200k, budget ₦3m per year", undefined, "with service charge below ₦200k"],
    ["preferably from March. Budget ₦3m per year", undefined, "from March"],
  ] as const) assert.deepEqual(wishes(`I need a flat in Karsana, ${body}`), ["Karsana", hard, preference], body);
  assert.deepEqual(wishes("I prefer a one bedroom in Karsana, in an estate, with a balcony. Budget ₦3m per year"), ["Karsana", undefined, "in an estate, with a balcony"]);
  assert.deepEqual(wishes("I prefer a house with low rent, budget ₦3m per year"), [undefined, undefined, "a house with low rent"]);
  // After “in an estate”, a later “in …” is the area only when it is a name.
  for (const body of ["in a quiet area, must be in good condition", "in an estate, available in January", "in a nice area, rent to be paid in advance", "in a quiet street with light in the compound", "in a quiet area near a school"]) assert.equal(wishes(`I need a flat ${body}. Budget ₦3m per year`)[0], undefined, body);
  // A remark with a price never replaces a saved area. A date, an amount or a place name alone is not a preference.
  for (const body of ["House in Kano, in an estate for ₦3m", "House in Kano (preferably new) ₦3m", "House in Kano, preferably new ₦3m", "House in Kano - in a good street ₦3m", "My sister has a flat in Kano (in an estate) with a budget of ₦3m", "I want it in a quiet street with light in the compound"]) assert.equal(wishes(body, { areaKnown: true, budgetKnown: true })[0], undefined, body);
  assert.equal(wishes("House in most places, in an estate ₦3m")[0], undefined);
  for (const body of ["Ideally next month", "Preferably next month", "Ideally by March 10", "Ideally ₦4m per year", "My budget is ideally ₦4m per year"]) assert.equal(wishes(body, { areaKnown: true, budgetKnown: true })[2], undefined, body);
  // A place name alone is the area only when Neo has just asked for it.
  for (const lead of ["Ideally", "Preferably"]) {
    assert.deepEqual(wishes(`${lead} Karsana`, { areaAsked: true }), ["Karsana", undefined, undefined]);
    assert.deepEqual(wishes(`${lead} Karsana`), [undefined, undefined, "Karsana"]);
    assert.deepEqual(wishes(`${lead} Furnished`, { areaAsked: true }), [undefined, undefined, "Furnished"]);
  }
  // A stated budget or a request for a change is not a remark, so the area counts, with or without capitals.
  const known = { areaKnown: true, budgetKnown: true };
  for (const [body, area, context] of [
    ["2 bedroom flat in karsana, preferably in an estate, budget ₦3m per year", "karsana", {}],
    ["2 bedroom flat in lekki phase 1 (preferably in an estate), budget 3m per year", "lekki phase 1", {}],
    ["2 bedroom flat in karsana, preferably with service charge under ₦200k. Budget ₦3m per year", "karsana", {}],
    ["Change it to a flat in Gwarinpa, preferably in an estate, budget ₦4m per year", "Gwarinpa", known],
    ["Actually in Gwarinpa, preferably in an estate, budget ₦4m per year", "Gwarinpa", known],
    ["Actually a flat in Gwarinpa (preferably in an estate), budget ₦4m per year", "Gwarinpa", known],
    ["i need a flat in an estate in gwarinpa, budget ₦4m per year", "gwarinpa", known],
    ["I need a flat in Karsana - I prefer a balcony, budget ₦3m per year", "Karsana", {}],
    ["I need a flat in Karsana and I would prefer a balcony. Budget ₦3m per year", "Karsana", {}],
    ["I need a flat in Karsana - budget ₦3m per year", "Karsana", {}],
    ["I need a flat in a place. Payment in Naira. Budget ₦3m per year", undefined, {}],
  ] as const) assert.equal(wishes(body, context)[0], area, body);
  for (const price of ["rent ₦3m per year", "yearly rent ₦3m", "up to ₦3m per year", "under ₦3m per year", "below ₦3m a year", "no pass ₦3m per year", "total package ₦3m", "max ₦3m per year", "budget ₦3m per year"]) {
    assert.equal(wishes(`one bedroom apartment in karsana, preferably in an estate, ${price}`)[0], "karsana", price);
    assert.equal(wishes(`Actually in Gwarinpa, ideally in an estate, ${price}`, known)[0], "Gwarinpa", price);
  }
  // A line break, a condition or “it” also ends the area, whatever price follows.
  for (const rest of ["\npreferably in an estate, ₦3m per year", "\n- ₦3m per year", "\n(₦3m per year)", ", preferably in an estate, it should be ₦3m per year", ", preferably in an estate if it is ₦3m per year"]) {
    assert.equal(wishes(`one bedroom apartment in karsana${rest}`)[0], "karsana", rest);
    assert.equal(wishes(`2 bedroom flat in Gwarinpa${rest}`, known)[0], "Gwarinpa", rest);
  }
  for (const body of ["I need a flat in a good estate in january", "I need a flat in a quiet area in peace", "I will pay in a month in full"]) assert.equal(wishes(body, known)[0], undefined, body);
  assert.deepEqual(wishes("I need a flat in Karsana, must be secure and ideally located. Budget ₦3m per year"), ["Karsana", "secure and ideally located", undefined]);
  assert.deepEqual(wishes("I need a flat in Karsana, preferably with service charge (₦200k), and parking"), ["Karsana", undefined, "with service charge (₦200k), and parking"]);
  assert.equal(extractHomesFollowUpDemandCriteria("I prefer to pay ₦3m per year", "2027-01-01T12:00:00Z").criteria.preferences, "to pay ₦3m per year");
  // A dash or bracket before a price or a second name does not decide the area.
  for (const body of ["flat in Abuja (Karsana) for ₦3m", "House in Kano - ₦3m"]) assert.equal(read(body)[0], undefined, body);
});

test("the area is the place of the home asked for, without a date or a description of the home", () => {
  const now = "2027-01-01T12:00:00Z";
  for (const [message, area] of [
    ["I stay in Kubwa. I need a flat in Gwarinpa", "Gwarinpa"],
    ["i stay in kubwa, i need a flat in gwarinpa", undefined],
    ["My office is in Wuse, I'm looking for a 2 bedroom flat in Lekki Phase 1. My budget is ₦3m per year", "Lekki Phase 1"],
    ["I don't want a flat in Kubwa, I need a flat in Gwarinpa", "Gwarinpa"],
    ["I need a flat in Lekki, I do not want a house in Ajah", "Lekki"],
    ["I need a flat in Gwarinpa, I work in Maitama", "Gwarinpa"],
    ["I live in Kubwa but I need a flat in Gwarinpa for ₦3m per year", "Gwarinpa"],
    ["I stay in Kubwa. I need a flat in Port Harcourt in a quiet area, ₦3m per year", undefined],
    ["I stay in Kubwa. I need a flat in victoria island", undefined],
    ["I stay in Kubwa. I need accommodation in Gwarinpa", "Gwarinpa"],
    ["3 bedroom flat in Lekki, budget ₦5m per year. I need to leave my current place in Ajah by March", "Lekki"],
    ["2 bedroom in Yaba. I no want house in Karu", "Yaba"],
    ["Flat in Lekki. I have stopped looking for a flat in Ajah", "Lekki"],
    ["In Lekki. I want to sell my house in Ajah", "Lekki"],
    ["I am looking in Lekki. I need a flat in Phase 1", "Lekki"],
    ["I live in Lekki. I need a 2 bedroom flat around here, budget ₦3m per year", "Lekki"],
    ["I stay in Lekki, I need a flat in that area", "Lekki"],
    ["I work in Yaba. I need a flat in two weeks", "Yaba"],
    ["I stay in Yaba. I need a flat in quiet environment", "Yaba"],
    ["2 bedroom flat near my office in Lekki. My parents need a house in Ajah", "Lekki"],
    ["Somewhere to live in Lekki. My parents need a house in Ajah", "Lekki"],
    ["I stay in Kubwa. I need a mini flat in Gwarinpa", "Gwarinpa"],
    ["I no longer want a flat in Kubwa. I need a flat in Gwarinpa", "Gwarinpa"],
    ["I am in Nigeria now, 2 bedroom flat in Yaba in a quiet area, I used to want a flat in Ajah", "Yaba"],
    ["I live in Lekki. I need a 2 bedroom flat around me, budget ₦3m per year", "Lekki"],
    ["I live in Lekki. I need a flat in 2 weeks", "Lekki"],
    ["I work in Yaba, I need a flat around 3m per year", "Yaba"],
    ["I live in Gwarinpa. I need a flat in First Avenue", "Gwarinpa"],
    ["I live in Lekki. I need a flat in some leafy place", undefined],
    ["I stay in Kubwa. I need a flat in Gwarinpa please", "Gwarinpa"],
    ["I stay in Kubwa. I need a flat in Gwarinpa with parking for my family", "Gwarinpa"],
    ["I stay in Kubwa. I need a flat in Port harcourt", "Port harcourt"],
    ["I live in Lekki. I need a flat in Feb", "Lekki"],
    ["I live in Lekki. I need a flat in Early February", "Lekki"],
    ["I LIVE IN LEKKI. I NEED A FLAT IN SERVICED ESTATE", undefined],
    ["I LIVE IN LEKKI. I NEED A FLAT IN SERVICED ESTATE, BUDGET 3m PER YEAR", undefined],
    ["I LIVE IN LEKKI. I NEED A FLAT IN SERVICED ESTATE, BUDGET 3 million PER YEAR", undefined],
    ["I live in Lekki. I need accommodation near my office. I want to find a place in Ajah for my mum", undefined],
    ["I live in Kubwa close to my office. I need a flat in Gwarinpa", "Gwarinpa"],
    ["I stay in Kubwa near the market and I need a 2 bedroom flat in Gwarinpa", "Gwarinpa"],
    ["I stay in Kubwa. I need a flat in Gwarinpa sir", "Gwarinpa"],
    ["I stay in Kubwa. I need a flat in Gwarinpa for rent", "Gwarinpa"],
    ["I stay in Kubwa. I need a flat in Gwarinpa right now", "Gwarinpa"],
    ["I stay in Kubwa. I need a flat in Ikeja G.R.A", undefined],
    ["I stay in Lekki. I need a 2 bedroom close to my place. I want to find a place in Ajah for my mum later", undefined],
    ["I don't want a flat in Kubwa. I need a flat around my office", undefined],
    ["Please not in Kubwa. I need a flat in Gwarinpa", "Gwarinpa"],
    ["My new job is in Wuse. I need a flat in Lekki phase 1", "Lekki phase 1"],
    ["My preference is in Lekki. I could also find a flat in Ajah", "Lekki"],
    ["I don't need anything fancy in Lekki. My parents need a house in Ajah", "Lekki"],
    ["I work in Lekki. It is hard to find a flat in Ajah", "Lekki"],
    ["In Lekki. I need a flat in good condition", "Lekki"],
    ["In Karsana, I need a flat in an estate", "Karsana"],
    ["I need a flat in Lekki from March", "Lekki"],
    ["I need a flat in Lekki from 10 March", "Lekki"],
    ["I need a flat in Lekki in good condition", "Lekki"],
    ["I need a flat in good condition in Lekki", "Lekki"],
    ["I need a flat (in an estate) in lekki phase 1", "lekki phase 1"],
    ["I need a flat in an estate in lekki phase 1", "lekki phase 1"],
    ["I need a flat (in a quiet area) in good condition", undefined],
    ["I need a flat (in a gated estate) in the next month", undefined],
  ] as const) for (const areaKnown of [false, true]) assert.equal(extractHomesFollowUpDemandCriteria(message, now, { areaKnown }).criteria.areaLabel, area, message);
});

test("a later sentence of an explicit change is read or named, never dropped", () => {
  const read = (rest: string) => readHomesSearchEdit(`Change the area to Lekki, preferably in an estate. ${rest}`, "2027-01-01T12:00:00Z", { areaLabel: "Karsana", apartmentType: "2 bedroom flat" }) as HomesSearchEdit;
  for (const rest of ["I can pay ₦5m per year", "I want to pay ₦5m per year", "Put my budget at ₦5m per year"]) assert.deepEqual([read(rest).criteria.maxRentMinorUnits, read(rest).unread], [500_000_000, []], rest);
  for (const rest of ["I can move in on 10 May", "Move in 10 May"]) assert.deepEqual([read(rest).criteria.moveInStart, read(rest).unread], ["2027-05-10", []], rest);
  for (const rest of ["I can pay monthly", "No limit", "My budget can be more", "Total package", "Total ₦200k", "Move in between 10 May and 10 June", "Rent between ₦4m a year and ₦5m a year", "I can pay ₦50k per month for parking"]) {
    const { criteria, unread } = read(rest);
    assert.deepEqual([criteria, unread], [{ areaLabel: "Lekki", preferences: "in an estate" }, [rest]], rest);
  }
});

test("home details are read in any order, and only when the message says nothing else", () => {
  const now = "2027-01-01T10:00:00.000Z", read = (text: string) => { const all = readHomesDetails(text, now); if (!all) return; const { namesHome: _, plainBeds: _beds, specific: _specific, ...rest } = all; return rest; };
  const all = { areaLabel: "Ilorin", apartmentType: "two bedroom apartment", maxRentMinorUnits: 50_000_000 };
  for (const text of ["Apartment for Ilorin, two bedroom, 500k per annum", "a two bedroom apartment in Ilorin, ₦500,000 a year", "I need an apartment in Ilorin, two bedroom, my budget is 500k",
    "Please find me a two bedroom apartment for Ilorin 500k yearly", "500k per annum, two bedroom apartment, Ilorin", "Apartment for my mum in Ilorin, two bedroom, 500k per annum"]) assert.deepEqual(read(text), all, text);
  for (const [text, expected] of [["apartment for ilorin, two bedroom, 500k per annum", { ...all, areaLabel: "ilorin" }], ["Ilorin", { areaLabel: "Ilorin" }], ["in ilorin please", { areaLabel: "ilorin" }],
    ["Ilorin, Kwara", { areaLabel: "Ilorin, Kwara" }], ["Yaba Lagos", { areaLabel: "Yaba Lagos" }], ["Lekki Phase 1, 2 bedrooms", { areaLabel: "Lekki Phase 1", apartmentType: "2 bedroom" }],
    ["ilorin 500k", { areaLabel: "ilorin", maxRentMinorUnits: 50_000_000 }], ["My budget is 500k and I want it in Ilorin", { areaLabel: "Ilorin", maxRentMinorUnits: 50_000_000 }],
    ["self con in Ilorin, 200k", { areaLabel: "Ilorin", apartmentType: "self contain", maxRentMinorUnits: 20_000_000 }], ["N1.5m", { maxRentMinorUnits: 150_000_000 }], ["I can pay up to 900k", { maxRentMinorUnits: 90_000_000 }], ["not more than 900k", { maxRentMinorUnits: 90_000_000 }],
    ["Between 400k and 500k", { several: "rents" }], ["Bodija, Ibadan", { areaLabel: "Bodija, Ibadan" }], ["lagos ikorodu 2 bedroom 500k", { areaLabel: "lagos ikorodu", apartmentType: "2 bedroom", maxRentMinorUnits: 50_000_000 }], ["Ok, Ilorin thanks", { areaLabel: "Ilorin" }], ["the house rent is 500k", { unsure: true, maxRentMinorUnits: 50_000_000 }], ["Duplex in Lekki, 5 bedroom, 5m a year", { areaLabel: "Lekki", apartmentType: "5 bedroom duplex", maxRentMinorUnits: 500_000_000 }], ["Yaba or Surulere, 2 bedroom, 1m", { several: "areas", apartmentType: "2 bedroom", maxRentMinorUnits: 100_000_000 }],
    ["Ikeja, Lagos, Nigeria. 2 bedroom. 2m", { areaLabel: "Ikeja, Lagos, Nigeria", apartmentType: "2 bedroom", maxRentMinorUnits: 200_000_000 }], ["5 bedroom in Lekki, 5m", { areaLabel: "Lekki", apartmentType: "5 bedroom", maxRentMinorUnits: 500_000_000 }], ["Budget: 500k", { maxRentMinorUnits: 50_000_000 }], ["Location: Yaba, Type: 2 bedroom flat, Budget: 1m", { areaLabel: "Yaba", apartmentType: "2 bedroom flat", maxRentMinorUnits: 100_000_000 }],
    ["Yaba - 2 bedroom flat - 1m", { areaLabel: "Yaba", apartmentType: "2 bedroom flat", maxRentMinorUnits: 100_000_000 }], ["Good morning, 2 bedroom flat in Yaba", { areaLabel: "Yaba", apartmentType: "2 bedroom flat" }], ["Maybe Ajah", { areaLabel: "Ajah" }], ["Lekki instead", { areaLabel: "Lekki" }],
    ["two bedroom flat in Ilorin, preferably an estate", { areaLabel: "Ilorin", apartmentType: "two bedroom flat", preferences: "an estate" }]] as const)
    assert.deepEqual(read(text), expected, text);
  // A name that nothing shows to be a place is only offered, and only beside a home or after “in”. Alone it may be any reply.
  assert.deepEqual(read("Apartment for Zanguwa, two bedroom"), { areaToConfirm: "Zanguwa", apartmentType: "two bedroom apartment" });
  assert.deepEqual(read("in zanguwa"), { areaToConfirm: "zanguwa" });
  assert.deepEqual(read("two bedroom in Zanguwa"), { areaLabel: "Zanguwa", apartmentType: "two bedroom" });
  for (const text of ["Increase the second budget by ₦10,000.", "I have two budgets: ₦100,000 for a phone and ₦30,000 for headphones.", "my budget for a phone is 100k", "iPhone 13, 500k", "Samsung 500k", "Uber 2k",
    "Never mind", "I don't know", "Somewhere quiet", "Not Ajah", "not in Ajah", "Anywhere", "Furnished, two bedroom, 500k", "Zanguwa", "Samsung", "Alright", "Lol", "Forget it", "Pay Ojo 50k", "I can pay Ojo 50k", "Thanks Ojo", "Thanks, Ojo", "Thank you, Ojo", "Thank you Anthony", "Hello Ojo", "I need 6 bed sheets", "I am Ojo", "I'm in Lagos", "I am from Kano", "My house rent is 500k", "March", "08031234567", "50k per month", "Total package 500k", "I need 50k", "Increase my apartment budget by 10k", "Share my apartment, 500k",
    "I have an apartment in Ilorin, two bedroom, 500k per annum", "My friend has an apartment in Lekki for 3m", "The apartment I visited in Lekki was 3m a year and too small"])
    assert.equal(read(text), undefined, text);
});

test("the bedrooms on their own belong to the home asked for, and never to its area", () => {
  const read = (text: string) => { const { areaLabel, apartmentType } = extractHomesFollowUpDemandCriteria(text, "2027-01-01T10:00:00.000Z").criteria; return [areaLabel, apartmentType]; };
  for (const [text, expected] of [["Apartment for my mum in Ilorin, two bedroom, 500k per annum", ["Ilorin", "two bedroom apartment"]], ["I need a flat in Asokoro Extension, Abuja, 2 bedroom", ["Asokoro Extension, Abuja", "2 bedroom flat"]],
    ["I need a flat in Yaba. I live in one now, 3 bedroom, too big.", ["Yaba", "flat"]], ["I need a flat in Yaba, my sister has one, 4 bedroom", ["Yaba", "flat"]],
    ["I need a flat in Lekki, Flat Top Estate", ["Lekki, Flat Top Estate", "flat"]], ["I need a flat in Asokoro, Bungalow Estate, Abuja", ["Asokoro, Bungalow Estate, Abuja", "flat"]]] as const)
    assert.deepEqual(read(text), expected, text);
  // A complete request keeps its whole area, and only a real number of bedrooms counts.
  for (const [text, specific] of [["I need 2 beds, 100k", false], ["I want one bed", false], ["1 bed, 50k", false], ["2 bedroom, 100k", true], ["2 bed flat, 500k", true]] as const) assert.equal(readHomesDetails(text, undefined)?.specific, specific, text);
  const whole = (text: string) => extractHomesFollowUpDemandCriteria(text, "2027-01-01T10:00:00.000Z").criteria;
  for (const area of ["Bodija, Ibadan", "Tanke, Ilorin", "lagos ikorodu", "lekki ajah"]) assert.equal(whole(`I need a 2 bedroom flat in ${area}, 500k a year`).areaLabel, area);
  assert.equal(whole("I need a five bedroom duplex in Lekki").apartmentType, "five bedroom duplex");
  for (const text of ["I need 6 bed sheets", "Looking for 5 bed frames under 200k"]) assert.equal(whole(text).apartmentType, undefined, text);
});
