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

test("words, spaces and marks far from an amount keep the reading they had before the scan was made faster", () => {
  const gap = " ".repeat(400), filler = "red ".repeat(120);
  // Recorded from programme/neo-core at f019ce78: where each amount starts and ends, its direction, and its kobo.
  const cases: [mode: "search" | "reply", message: string, amounts: string[]][] = [
    ["search", `budget${gap}-${gap}5000 shoes`, ["0-811 exact 500000"]],
    ["search", `I can't ${filler}pay more than 20k`, ["492-505 cap 2000000"]],
    ["search", `not ${"pay ".repeat(120)}under 5k`, ["0-492 floor 500000"]],
    ["search", `whether ${filler}above 5k`, ["488-496 unclear 500000"]],
    ["search", `maybe ${filler}at least 5k`, ["486-497 unclear 500000"]],
    ["search", `willing to${gap}spend ${filler}above 5k`, ["896-904 floor 500000"]],
    ["search", `I don't think, ${"red, ".repeat(120)}it can go above 20k`, ["625-634 cap 2000000"]],
    ["search", "I can't pay, 5k, red, above 20k", ["13-15 exact 500000", "22-31 floor 2000000"]],
    ["search", "I can't pay, but red, above 20k", ["22-31 floor 2000000"]],
    ["search", "I can't pay, red, above 20k above 30k", ["2-27 cap 2000000", "28-37 cap 3000000"]],
    ["search", "I can't pay. above 20k", ["13-22 floor 2000000"]],
    ["search", "not above 5k not above 6k above 7k", ["0-12 cap 500000", "17-25 unclear 600000", "26-34 unclear 700000"]],
    ["search", `2 rooms${gap}to₦5000`, ["409-414 exact 500000"]],
    ["search", "size₦12000", []],
    ["search", "can (5000) pay (under 7k) above 9k", ["26-34 floor 900000"]],
    ["search", "I think (red) that (under 5k) pay 6k", ["34-36 exact 600000"]],
    ["search", "under 5k (above 6k (7k)", ["0-8 cap 500000"]],
    ["search", "can, under 5k, pay, under 6k, under 7k", ["5-13 cap 500000", "20-28 cap 600000", "30-38 cap 700000"]],
    ["search", "😀👨‍👩‍👧 under 5k 😀 ₦7000", ["11-19 cap 500000", "23-28 exact 700000"]],
    ["reply", `₦2m a year ${filler}5k a month`, ["0-3 exact 200000000", "491-493 exact 500000"]],
    ["reply", `cannot ${"pay ".repeat(17)}under 5000`, ["75-85 cap 500000"]],
    ["reply", "1.5,,6000 5,00x 7,000 1.55x 12345x 8000", ["5-9 exact 600000", "16-21 exact 700000", "35-39 exact 800000"]],
    ["reply", `5${gap}k and 6${gap}naira`, ["0-402 exact invalid_amount", "407-813 exact invalid_amount"]],
  ];
  for (const [mode, message, expected] of cases) {
    const amounts = scanLocalValues(message, mode).amounts.map(({ start, end, qualifier, money }) =>
      `${start}-${end} ${qualifier} ${!money.ok ? money.reason : money.value.qualifier === "range" ? "range" : money.value.minorUnits}`);
    assert.deepEqual(amounts, expected, message.slice(0, 60));
  }
  assert.deepEqual(scanLocalValues(`5 january${gap}.${gap}`, "reply").dates, [`5 january${gap}`]);

  // Rare wordings, each of which catches one mistake in the scan that the cases above let through.
  const rare: [message: string, amounts: string[]][] = [
    ["wont go,like5,over2naira", ["14-24 floor clear"]],
    ["4m/yr monthly", ["0-2 exact"]],
    ["cant suppose,please,over5naira", ["20-30 cap clear"]],
    ["no'less thaN624", ["3-15 cap clear"]],
    ["won’t negotiable go ,, mind over  5k", ["28-36 unclear clear"]],
  ];
  for (const [message, expected] of rare) {
    const amounts = scanLocalValues(message, "search").amounts.map(({ start, end, qualifier, clear }) => `${start}-${end} ${qualifier}${clear ? " clear" : ""}`);
    assert.deepEqual(amounts, expected, message);
  }
  assert.equal(scanLocalValues("(above9)", "search").text, ";above9;");
});

test("the work to read amounts grows in step with the length of the message", () => {
  const repeat = (part: string) => (length: number) => part.repeat(Math.ceil(length / part.length)).slice(0, length);
  const messages: [name: string, message: (length: number) => string][] = [
    ["price list", length => Array.from({ length: length / 16 }, (_, row) => `Gown ${row} - ₦${5000 + row}`).join("\n").slice(0, length)],
    ["sizes", repeat("size 12 red ")],
    ["one long clause", repeat("under 5000 ")],
    ["no refusal", repeat("above 5000 ")],
    ["a clause for each comma", repeat("under 5k, ")],
    ["commas, then amounts", length => repeat("a, ")(length / 2) + repeat("above 5k ")(length / 2)],
    ["helper words, then amounts", length => "no " + repeat("pay ")(length / 2) + repeat("above 5k ")(length / 2)],
    ["amounts glued to words", repeat("size12000 ")],
    ["brackets", repeat("() ")],
    ["digits that are not an amount", length => "1".repeat(length) + "x"],
    ["spaces inside an amount", length => `5${" ".repeat(length)}k`],
    ["spaces after a date", length => `5 january${" ".repeat(length)}x`],
  ];
  // CPU time of this thread, not time on the clock, so a busy machine does not count. Some machines count it in steps of a millisecond or
  // more, so both sides read the same number of characters: one long message, or sixteen short ones. The best of a few runs leaves out one-off work.
  const cost = (message: string, times: number) => Math.min(...Array.from({ length: 5 }, () => {
    const before = process.threadCpuUsage();
    for (let time = 0; time < times; time++) scanLocalValues(message, "search");
    const { user, system } = process.threadCpuUsage(before);
    return user + system;
  }));
  for (const [name, message] of messages) {
    const short = cost(message(2_048), 16), long = cost(message(32_768), 1);
    // The same work when it grows in step with the length. Reading the rest of the text for each amount makes the long one sixteen times as much.
    assert.ok(long < Math.max(short, 5_000) * 4, `${name}: ${short} µs for sixteen messages of 2,048 characters, ${long} µs for one of 32,768`);
  }
});
