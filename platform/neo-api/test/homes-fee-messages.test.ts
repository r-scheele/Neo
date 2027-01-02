import assert from "node:assert/strict";
import test from "node:test";
import { readListingFees } from "../../../whatsapp/neo-homes/src/homes-conversation";
import { extractHomesFollowUpDemandCriteria, type HomesDemandContext } from "../src/homes/homes-language";
import { extractRentalCosts } from "../src/homes/homes-rental-costs";
import { scanLocalValues } from "../src/shared/local-values";

const names = ["Service charge", "Agency fee", "Agreement and Legal", "Legal fee", "Caution fee"];
const fees = (message: string) => readListingFees(message, names);
const home = (message: string, context?: HomesDemandContext) => extractHomesFollowUpDemandCriteria(message, "2026-12-26T10:00:00.000Z", context);
const answer = (message: string) => home(message, { allowBareBudget: true, pendingBudget: { minorUnits: 200_000_000, unconfirmedPeriod: "annual" } });

const fee = (label: string, naira: number, rest: object = {}) => ({ label, amountMinorUnits: naira * 100, cadence: "unknown", dueTiming: "unknown", ...rest });
const which = (label: string, ...amounts: string[]) => ({ label, question: `Which listing amount do you mean, ${amounts.join(" or ")}?` });
const periods = "How many fee periods are due upfront? Send the fee again with that number.";
const annual = { cadence: "annual" }, monthly = { cadence: "monthly" };

// Every expected result in this file was recorded before the readers were changed to read a long message once.
test("a fee message with repeated numbers, periods, uncertain words and names reads the same", () => {
  const gap = " ".repeat(300);
  const recorded: [message: string, fees: object[], unread?: object[]][] = [
    ["Legal fee ₦100k maybe not yet sure refundable agency fee ₦50k monthly and caution fee ₦20k",
      [fee("Agency fee", 50_000, monthly), fee("Caution fee", 20_000)], [{ label: "Legal fee" }]],
    ["agreement and legal 5k", [fee("Agreement and legal", 5_000)]],
    [`Service charge${gap}₦5k${gap}per${gap}month, the, of 6k`, [], [which("Service charge", "₦5,000", "₦6,000")]],
    ["legal 5k for 2 years upfront, x and y and z 7k", [fee("Legal", 5_000, { dueTiming: "upfront", periodsDueUpfront: 2 }), fee("X and y and z", 7_000)]],
    ["Legal fee 5k 5 months5 agency fee 6k", [fee("Legal fee", 5_000), fee("Agency fee", 6_000)]],
    ["one thousand naira legal fee two thousand naira agency fee ₦3k", [fee("Agency fee", 3_000)], [which("Legal fee two thousand naira", "₦1,000", "₦2,000")]],
    ["two hundred and fifty thousand naira agency fee", [fee("Agency fee", 250_000)]],
    ["five naira legal ( % or so deposit diesel levy", [], [{ label: "Legal ( %" }, { label: "Deposit diesel levy" }]],
    // Periods. "a month" is read before "p.a". A period that is taken out can bring "a" and a later "month" together.
    ["p.a month legal ₦5k", [fee("P. legal", 5_000, monthly)]],
    ["p.a monthly month legal fee ₦5k", [fee("P. legal fee", 5_000)]],
    ["service charge 5k a yearly month legal 6k", [fee("Service charge", 5_000, annual), fee("Legal", 6_000)]],
    ["/year month 5k", [fee("Month", 5_000, annual)]],
    ["service charge ₦5k /year", [fee("Service charge", 5_000, annual)]],
    ["service charge 5k p.a legal 6k", [fee("Service charge", 5_000, annual), fee("Legal", 6_000)]],
    ["service charge 5k 2 years legal 6k", [fee("Legal", 6_000)], [{ label: "Service charge", question: periods }]],
    ["5k yearly legal 6k", [], [which("Legal", "₦5,000", "₦6,000")]],
    ["diesel 5k month caution fee", [fee("Diesel", 5_000, monthly)]],
    // Where one fee ends and the next one starts.
    ["one yearly million roughly agency fee 5k", [fee("Agency fee", 5_000)]],
    ["maybe ₦ one yearly million legal fee one yearly million caution fee one yearly million service charge one naira5k agency fee 6k",
      [fee("Service charge one naira", 6_000)], [{ label: "One million legal fee one million" }, { label: "Caution fee one million" }]],
    ["p.a a month month legal fee ₦5k", [fee("P. legal fee", 5_000)]],
    ["maybe pending roughly unsure legal fee 5k caution fee 6k agency fee 7k", [fee("Agency fee", 7_000)], [{ label: "Caution fee" }]],
    ["maybe pending roughly unsure legal fee five naira caution fee 6k agency fee 7k", [fee("Agency fee", 7_000)], [{ label: "Caution fee 6k" }]],
    ["maybe pending roughly unsure agency fee 5x pending caution fee 6k", [fee("Caution fee", 6_000)], [{ label: "X" }]],
    ["diesel maybe legal 5k", [fee("Legal", 5_000)]],
    ["5k legal 6k agency fee", [], [which("Legal", "₦5,000", "₦6,000"), { label: "Agency fee" }]],
    ["5k legal 5k 5k", [], [which("Legal", "₦5,000", "₦5,000", "₦5,000")]],
    // Parts that join the part before them.
    ["diesel, 5k", [fee("Diesel", 5_000)]],
    ["price of a & 5k", [fee("Price of a &", 5_000)]],
    ["total cost of repairs to the building & 5k", [fee("Total cost of repairs to the building &", 5_000)]],
    ["maybe\n5,000    5k", [], [{ label: "maybe 5,000 5k" }]],
    // Words around a name.
    ["diesel is 5k", [fee("Diesel", 5_000)]],
    ["5k a", [], [{ label: "₦5,000" }]],
    ["5k price", [], [{ label: "₦5,000" }]],
    ["of price 5k", [], [{ label: "₦5,000" }]],
  ];
  for (const [message, expected, unread = []] of recorded) assert.deepEqual(fees(message), { fees: expected, unread }, message);
  assert.equal(fees("one\nmillion"), undefined);
});

test("helper words, requests and periods around a budget read the same", () => {
  const limit = (maxRentPeriod: string) => ({ maxRentMinorUnits: 200_000_000, maxRentPeriod });
  const confirm = (amount = "₦2,000,000", unconfirmedBudgetPeriod = "unknown") => ({ criteria: { unresolvedBudgetMinorUnits: amount.startsWith("₦500") ? 50_000_000 : 200_000_000, unconfirmedBudgetPeriod },
    budgetQuestion: `Is ${amount} your limit? Reply yes, or send your limit, for example ₦2m a year.` });
  const meaning = (rest: object = {}) => ({ criteria: { ...rest, unresolvedBudgetMinorUnits: 200_000_000 },
    budgetQuestion: "Is ₦2m your rent limit or your Total package limit? For rent, include monthly or annual, for example “rent ₦2m per year”." });
  const recorded: [message: string, expected: object, context?: HomesDemandContext][] = [
    ["I am willing to pay 2m a year", { criteria: limit("annual") }],
    ["I am willing to pay 2m a year", { criteria: limit("annual") }, { budgetKnown: true }],
    ["I'll pay 2m a year", { criteria: limit("annual") }],
    ["I can pay I'll pay 2m a year", confirm("₦2,000,000 a year", "annual")],
    ["I need a flat in Yaba, fit only even go pay 2m a year", { criteria: { apartmentType: "flat", areaLabel: "Yaba", ...limit("annual") } }],
    ["fit even go 2m a year", { criteria: limit("annual") }],
    ["fit only 2m", confirm()],
    ["2m go fit", meaning()],
    ["2m go even", confirm()],
    ["2m fit dey", confirm()],
    ["₦500k to dey yearly go", confirm("₦500,000 a year", "annual")],
    ["find a flat but 2m", meaning({ apartmentType: "flat" })],
    ["a flat find house but 2m a year", { criteria: { apartmentType: "flat", ...limit("annual") } }],
    ["find, 2m", confirm()],
    ["I need to find a flat, I need 2m a year", { ...confirm("₦2,000,000 a year", "annual"),
      criteria: { apartmentType: "flat", unresolvedBudgetMinorUnits: 200_000_000, unconfirmedBudgetPeriod: "annual" } }],
    ["2m p.a", { criteria: limit("annual") }],
    ["2m a month", { criteria: limit("monthly") }],
    ["p.a month 2m", confirm("₦2,000,000 a month", "monthly")],
  ];
  for (const [message, expected, context] of recorded) assert.deepEqual(home(message, context), expected, message);
});

test("the label, the period and a second line of a rent read the same", () => {
  const recorded: [message: string, expected: object][] = [
    ["Rent: ₦500,000 per month", { rent: "₦500,000", rentPeriod: "monthly" }],
    ["Rent is ₦500,000 monthly", { rent: "₦500,000", rentPeriod: "monthly" }],
    ["Rent is ₦500,000 /year", { rent: "₦500,000", rentPeriod: "annual" }],
    ["Rent : ₦500,000 annual", { rent: "₦500,000", rentPeriod: "annual" }],
    ["Rent is 5%\n5%", { rent: "5% 5%" }],
    ["Rent : 5%\n5%", { rent: "5% 5%" }],
  ];
  for (const [message, expected] of recorded) assert.deepEqual(extractRentalCosts(message, []).input, { originalDescription: message, charges: [], ...expected }, message);
});

test("the work to read fees and requests grows in step with the length of the message", () => {
  // Whole words only, so that the parts of a message still meet where one run ends and the next one starts.
  const repeat = (parts: string | string[], end = "", start = "") => (length: number) =>
    start + [parts].flat().map((part, _, all) => part.repeat(Math.floor(length / all.length / part.length))).join("") + end;
  const readings: [name: string, read: (message: string) => unknown, message: (length: number) => string][] = [
    ["numbers", fees, repeat("1 ")],
    ["numbers in brackets", fees, repeat("0 (")],
    ["periods", fees, repeat("monthly ")],
    ["periods inside periods", fees, repeat(["per ", "year ", "to "], "", "agency ")],
    ["periods inside periods before a fee", fees, repeat(["a ", "month "], " agency fee 5k", "x ")],
    ["amounts without a name", fees, repeat("under 5k, ")],
    ["uncertain words", fees, repeat("maybe ")],
    ["written amounts", fees, repeat("five thousand naira ")],
    ["words around a name", fees, repeat("to ", "x")],
    ...["=", "-", ":", "at ", "for "].map((part): typeof readings[number] => [`"${part}" after a name`, fees, repeat(part, "x 5k", "agency ")]),
    ["helper words", home, repeat("fit ", " 5k")],
    ["requests", home, repeat("find ", " 5k")],
    ["other requests", home, repeat("need ", " 5k")],
    ["periods before a budget", home, repeat("a year ", " 5k")],
    ["periods after a budget", home, repeat("yearly ", "", "flat in Yaba 5k ")],
    ...["a year ", "annual ", "yearly "].map((part): typeof readings[number] => [`"${part}" as an answer`, answer, repeat(part)]),
  ];
  // As in neo-long-messages.test.ts: CPU time of this thread, with the same number of characters on both sides.
  const cost = (read: (message: string) => unknown, message: string, times: number) => Math.min(...Array.from({ length: 3 }, () => {
    const before = process.threadCpuUsage();
    for (let time = 0; time < times; time++) read(message);
    const { user, system } = process.threadCpuUsage(before);
    return user + system;
  }));
  for (const [name, read, message] of readings) {
    const short = cost(read, message(1_024), 16), long = cost(read, message(16_384), 1);
    // Reading the prices has its own test, so its time is not counted against the fees.
    const prices = cost(text => scanLocalValues(text, "listing"), message(16_384), 1);
    assert.ok(long < Math.max(short * 3, 9_000, prices * 5),
      `${name}: ${short} µs for sixteen messages of 1,024 characters, ${long} µs for one of 16,384, ${prices} µs to read its prices`);
  }
});
