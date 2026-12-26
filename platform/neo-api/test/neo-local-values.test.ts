import assert from "node:assert/strict";
import test from "node:test";
import { parseLocalDate, parseLocalMobile, parseLocalMoney, scanLocalValues } from "../src/shared/local-values";
import { normalizeNigerianWhatsAppPhone } from "../src/shared/phone";
import { parseNigerianPriceConstraint } from "../src/commerce/commerce-language";
import { extractHomesFollowUpDemandCriteria } from "../src/homes/homes-language";

test("NGN resolves in integer kobo with source and correct qualifier", () => {
  const cases = [
    ["₦2k", "exact", 200_000],
    ["2m", "exact", 200_000_000],
    ["2.5m", "exact", 250_000_000],
    ["₦1,500,000", "exact", 150_000_000],
    ["under 150k", "cap", 15_000_000],
    ["around 150k", "approximate", 15_000_000],
    ["max ₦10.21", "cap", 1021],
    ["one hundred and fifty thousand naira", "exact", 15_000_000],
    ["two thousand naira", "exact", 200_000],
    ["₦0.00001k", "exact", 1],
  ] as const;
  for (const [source, qualifier, minorUnits] of cases) {
    assert.deepEqual(parseLocalMoney(source), {
      version: 1, source, ok: true, value: { currency: "NGN", qualifier, minorUnits, needsPeriod: false },
    });
  }
  for (const [source, reason] of [
    ["2", "missing_unit"], ["budget 2", "missing_unit"], ["₦1.001", "fractional_minor_unit"],
    ["₦90071992547409.92", "unsafe_amount"], ["₦1,00", "invalid_amount"], ["#invoice-42", "invalid_amount"],
    ["https://example.test/150k", "invalid_amount"],
  ] as const) {
    assert.deepEqual(parseLocalMoney(source), { version: 1, source, ok: false, reason });
  }
  assert.deepEqual(parseLocalMoney("like 150k", { salary: true }), {
    version: 1, source: "like 150k", ok: true,
    value: { currency: "NGN", qualifier: "approximate", minorUnits: 15_000_000, needsPeriod: true },
  });
  for (const source of ["₦", "NGN", "k", "max ₦"]) {
    assert.deepEqual(parseLocalMoney(source), { version: 1, source, ok: false, reason: "invalid_amount" });
  }
  for (const source of ["between like 20k and 25k", "around 20k and 25k"]) {
    const range = parseLocalMoney(source);
    assert.ok(range.ok && range.value.qualifier === "range", source);
    assert.deepEqual([range.value.minimumMinorUnits, range.value.maximumMinorUnits], [2_000_000, 2_500_000]);
  }
  const monthly = parseLocalMoney("150k per month", { salary: true });
  assert.ok(monthly.ok && monthly.value.period === "month" && !monthly.value.needsPeriod);
  assert.deepEqual(parseLocalMoney("₦2 to 3m"), {
    version: 1, source: "₦2 to 3m", ok: true,
    value: { currency: "NGN", qualifier: "range", minimumMinorUnits: 200_000_000, maximumMinorUnits: 300_000_000, needsPeriod: false },
  });
  const inferredRange = parseLocalMoney("2 to 3m");
  assert.ok(inferredRange.ok && inferredRange.value.qualifier === "range");
  assert.equal(inferredRange.value.minimumMinorUnits, 200_000_000);
});

test("a written amount may continue on the next line", () => {
  for (const mode of [undefined, "search", "reply", "listing"] as const) {
    for (const [source, minorUnits] of [
      ["one hundred\nfifty thousand naira", 15_000_000], ["one\nhundred and\r\nfifty thousand naira", 15_000_000], ["one  hundred fifty\tthousand naira", 15_000_000],
      ["twenty\nfive thousand naira", 2_500_000], ["one hundred and twenty  five thousand naira", 12_500_000], ["twenty-five thousand naira", 2_500_000],
    ] as const) {
      const amounts = scanLocalValues(`rent ${source} Lekki`, mode).amounts;
      assert.deepEqual(amounts.map(({ token, money }) => [token, money.ok && money.value.qualifier !== "range" && money.value.minorUnits]), [[source, minorUnits]]);
    }
  }
});

test("source-local days and times are stable through Lagos midnight", () => {
  const clock = () => new Date("2026-12-31T22:30:00Z"); // Thursday night in Lagos
  const cases = [
    ["today", "2026-12-31"], ["tomorrow", "2027-01-01"],
    ["Friday", "2027-01-01"], ["02/01/2027", "2027-01-02"],
  ] as const;
  for (const [source, date] of cases) {
    assert.deepEqual(parseLocalDate(source, { clock }), {
      version: 1, source, ok: true, value: { date, timeZone: "Africa/Lagos" },
    });
  }
  const afterMidnight = () => new Date("2026-12-31T23:30:00Z");
  for (const [source, sourceClock] of [["next Friday", clock], ["Friday", afterMidnight]] as const) {
    assert.deepEqual(parseLocalDate(source, { clock: sourceClock }), {
      version: 1, source, ok: false, reason: "ambiguous_date", candidates: ["2027-01-01", "2027-01-08"],
    });
  }
  const sameReading = parseLocalDate("next Friday", { clock: afterMidnight });
  assert.ok(sameReading.ok && sameReading.value.date === "2027-01-08");
  const exact = parseLocalDate("Friday at 9 am", { clock });
  assert.ok(exact.ok);
  assert.equal(exact.value.instant, "2027-01-01T08:00:00.000Z");
  const window = parseLocalDate("Friday morning", { clock });
  assert.ok(window.ok && window.value.partOfDay === "morning");
  for (const [source, reason] of [
    ["Friday morning", "missing_time"], ["Friday at 9", "ambiguous_time"],
    ["30/12/2026", "past"], ["02/01/27", "invalid_date"], ["31/02/2027", "invalid_date"],
  ] as const) {
    assert.deepEqual(parseLocalDate(source, { clock, requireTime: true }), { version: 1, source, ok: false, reason });
  }
  const missing = parseLocalDate("tomorrow", { clock: () => undefined });
  assert.ok(!missing.ok && missing.reason === "missing_source_time");
  for (const [source, reason] of [
    ["2027-03-14 02:30", "nonexistent_time"], ["2027-11-07 01:30", "ambiguous_time"],
  ] as const) {
    const dst = parseLocalDate(source, { clock, timeZone: "America/New_York" });
    assert.ok(!dst.ok && dst.reason === reason);
  }
});

test("synthetic mobile inputs normalize without turning partial input into a recipient", () => {
  for (const source of ["0801 555 0100", "2348015550100", "+234 (801) 555-0100"]) {
    assert.deepEqual(parseLocalMobile(source), { version: 1, source, ok: true, value: { e164: "+2348015550100" } });
    assert.equal(normalizeNigerianWhatsAppPhone(source), "+2348015550100");
  }
  assert.equal(parseLocalMobile("+08031234567").ok, false);
  const partialWithExtension = parseLocalMobile("0803123456 ext 7");
  assert.ok(!partialWithExtension.ok && partialWithExtension.reason === "phone_extension");
  for (const source of ["08015550", "+4408015550100", "call 08015550100", "08015550100 ext 1", "08005550100"]) {
    assert.equal(parseLocalMobile(source).ok, false, source);
  }
});

test("owner adapters keep references out of budget fields and preserve exact kobo", () => {
  assert.equal(parseNigerianPriceConstraint("https://example.test/from-30k-to-40k"), undefined);
  assert.equal(parseNigerianPriceConstraint("under ₦1.50"), undefined);
  assert.equal(parseNigerianPriceConstraint("budget 2"), undefined);
  assert.equal(parseNigerianPriceConstraint("from ₦30k to ₦0.001"), undefined);
  const now = "2026-12-31T22:30:00Z";
  const ambiguous = extractHomesFollowUpDemandCriteria("2", now, { allowBareBudget: true });
  assert.match(ambiguous.budgetQuestion ?? "", /couldn.t read “2” as a Naira amount/);
  assert.deepEqual(ambiguous.criteria, {});
  const exact = extractHomesFollowUpDemandCriteria("annual rent max ₦150,000.12, by Friday", now);
  assert.equal(exact.criteria.maxRentMinorUnits, 15_000_012);
  assert.equal(exact.criteria.moveInStart, "2027-01-01");
  const alternatives = extractHomesFollowUpDemandCriteria("move in Friday or Saturday", now);
  assert.equal(alternatives.moveDateNeedsClarification, true);
  assert.equal(alternatives.criteria.moveInStart, undefined);
  const nested = extractHomesFollowUpDemandCriteria("my annual rent budget is under 2.5m", now);
  assert.equal(nested.criteria.maxRentMinorUnits, 250_000_000);
});

test("WhatsApp numbers from other countries are kept, and a number without + is read as Nigerian", () => {
  for (const [source, expected] of [["+447700900123", "+447700900123"], ["+1 (415) 555-0123", "+14155550123"],
    ["+8613800138000", "+8613800138000"], ["+9595123456", "+9595123456"], ["+44 (0)7700 900123", "+447700900123"], ["08015550100", "+2348015550100"]] as const) {
    assert.equal(normalizeNigerianWhatsAppPhone(source), expected);
  }
  for (const source of ["447700900123", "+2341234", "+234601234567", "+0447700900123", "+4412", "+1234567890123456",
    "+44 7700 900123 ext 5", "+44 7700 900123 / 456"]) {
    assert.throws(() => normalizeNigerianWhatsAppPhone(source), /valid WhatsApp number/, source);
  }
});
