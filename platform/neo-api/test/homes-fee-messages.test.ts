import assert from "node:assert/strict";
import test from "node:test";
import { readListingFees } from "../../../whatsapp/neo-homes/src/homes-conversation";
import { extractHomesInitialDemandCriteria } from "../src/homes/homes-language";
import { scanLocalValues } from "../src/shared/local-values";

const names = ["Service charge", "Agency fee", "Agreement and Legal", "Legal fee", "Caution fee"];
const fees = (message: string) => readListingFees(message, names);
const home = (message: string) => extractHomesInitialDemandCriteria(message, "2026-12-26T10:00:00.000Z");
const fee = (label: string, naira: number, rest: object = {}) => ({ label, amountMinorUnits: naira * 100, cadence: "unknown", dueTiming: "unknown", ...rest });

// Recorded before the readers were changed to read a long message once.
test("a fee message with repeated numbers, uncertain words and names reads the same", () => {
  const gap = " ".repeat(300);
  const recorded: [message: string, expected: unknown][] = [
    ["Legal fee ₦100k maybe not yet sure refundable agency fee ₦50k monthly and caution fee ₦20k",
      { fees: [fee("Agency fee", 50_000, { cadence: "monthly" }), fee("Caution fee", 20_000)], unread: [{ label: "Legal fee" }] }],
    ["agreement and legal 5k", { fees: [fee("Agreement and legal", 5_000)], unread: [] }],
    [`Service charge${gap}₦5k${gap}per${gap}month, the, of 6k`,
      { fees: [], unread: [{ label: "Service charge", question: "Which listing amount do you mean, ₦5,000 or ₦6,000?" }] }],
    ["legal 5k for 2 years upfront, x and y and z 7k",
      { fees: [fee("Legal", 5_000, { dueTiming: "upfront", periodsDueUpfront: 2 }), fee("X and y and z", 7_000)], unread: [] }],
    ["Legal fee 5k 5 months5 agency fee 6k", { fees: [fee("Legal fee", 5_000), fee("Agency fee", 6_000)], unread: [] }],
    ["one thousand naira legal fee two thousand naira agency fee ₦3k", { fees: [fee("Agency fee", 3_000)],
      unread: [{ label: "Legal fee two thousand naira", question: "Which listing amount do you mean, ₦1,000 or ₦2,000?" }] }],
    ["five naira legal ( % or so deposit diesel levy", { fees: [], unread: [{ label: "Legal ( %" }, { label: "Deposit diesel levy" }] }],
    // "a month" is read before "p.a", so this fee is monthly.
    ["p.a month legal ₦5k", { fees: [fee("P. legal", 5_000, { cadence: "monthly" })], unread: [] }],
  ];
  for (const [message, expected] of recorded) assert.deepEqual(fees(message), expected, message);
});

test("helper words and requests before a budget read the same", () => {
  assert.equal(home("I need a flat in Yaba, fit only even go pay 2m a year").maxRentMinorUnits, 200_000_000);
  assert.equal(home("fit even go 2m a year").maxRentMinorUnits, 200_000_000);
  for (const message of ["I need to find a flat, I need 2m a year", "flat I need 2m a year"]) {
    assert.equal(home(message).maxRentMinorUnits, undefined, message);
    assert.equal(home(message).unresolvedBudgetMinorUnits, 200_000_000, message);
  }
});

test("the work to read fees and requests grows in step with the length of the message", () => {
  const repeat = (part: string, end = "") => (length: number) => part.repeat(Math.ceil(length / part.length)).slice(0, length) + end;
  const readings: [name: string, read: (message: string) => unknown, message: (length: number) => string][] = [
    ["numbers", fees, repeat("1 ")],
    ["numbers in brackets", fees, repeat("0 (")],
    ["periods", fees, repeat("monthly ")],
    ["amounts without a name", fees, repeat("under 5k, ")],
    ["uncertain words", fees, repeat("maybe ")],
    ["written amounts", fees, repeat("five thousand naira ")],
    ["words around a name", fees, repeat("to ", "x")],
    ["helper words", home, repeat("fit ", " 5k")],
    ["requests", home, repeat("find ", " 5k")],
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
