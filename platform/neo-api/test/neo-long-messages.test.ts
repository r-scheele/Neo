import assert from "node:assert/strict";
import test from "node:test";
import { extractHomesFollowUpDemandCriteria, isHomesSupplyIntent, type HomesDemandContext } from "../src/homes/homes-language";
import { asksAboutWebAccess } from "../src/shared/conversation-about-neo";
import { redactConversationText } from "../src/shared/conversation-shadow";
import { buyerSearchQuery, emptyCommerceSessionState } from "../src/shared/conversation-state";
import { inOrder, inOrderOnOneLine } from "../src/shared/words-in-order";

const now = "2026-12-26T10:00:00.000Z";
const gap = " ".repeat(30);
const answering: HomesDemandContext = { allowBareBudget: true, pendingBudget: { minorUnits: 200_000_000 } };
const homes = (body: string, context?: HomesDemandContext) => extractHomesFollowUpDemandCriteria(body, now, context).criteria;
const product = (body: string) => buyerSearchQuery(body, emptyCommerceSessionState(now));

test("long runs of the same character do not change what a message means", () => {
  const letters = "a".repeat(500);
  assert.equal(redactConversationText(`${letters} me.you+x@mail.co.uk, a@b ${letters}@neo.ng code${gap}:${gap}abc123`),
    `${letters} [redacted-email], a@b [redacted-email] [redacted-secret]`);

  assert.deepEqual(homes(`yes${gap}a year${gap}please${gap}!${gap}`, answering), homes("yes a year please!", answering));
  assert.equal(homes("yes a year please!", answering).maxRentMinorUnits, 200_000_000);

  assert.equal(homes(`2 bedroom flat in Yaba${gap}budget 2m yearly`).areaLabel, "Yaba");
  assert.equal(homes("flat in Yaba after landlord has approved").areaLabel, "Yaba");
  assert.equal(homes("flat in Yaba after approval").areaLabel, "Yaba");
  assert.equal(homes("flat in Yaba after rain and approved").areaLabel, "Yaba after rain and approved");
  assert.equal(homes("flat in Yaba after approved5").areaLabel, "Yaba after approved5");

  assert.equal(product("I asked for red  shoes, not bags"), "red  shoes");
  assert.equal(product(`I asked for a gown${gap}but you're showing shoes`), "gown");
  assert.equal(product("asked for bags\nI asked for shoes."), "shoes");
  const unnamed = `I asked for${gap}but you're showing shoes\nasked for bags.`;
  assert.equal(product(unnamed), unnamed);

  assert.equal(asksAboutWebAccess("Neo, can you search the web?!.."), true);
  assert.equal(asksAboutWebAccess("Neo, I like the web..."), false);
});

test("words in order are found across lines, or only within one line", () => {
  const show = /\b(?:show|list)\b/i, shop = /\bshop\b/i, status = /\bstatus\b/i;
  for (const [text, across, within] of [
    ["show my shop status", true, true], ["show my\nshop status", true, false], ["status of my shop, show", false, false],
    ["shop show shop\nstatus list shop status", true, true], ["show shop", false, false], ["", false, false],
  ] as const) {
    assert.equal(inOrder(text, show, shop, status), across, text);
    assert.equal(inOrderOnOneLine(text, show, shop, status), within, text);
  }
});

test("the work to read a message grows in step with its length", () => {
  const repeat = (part: string) => (length: number) => part.repeat(Math.ceil(length / part.length)).slice(0, length);
  const spaces = (start: string, end: string) => (length: number) => start + " ".repeat(length) + end;
  const readings: [name: string, read: (message: string) => unknown, message: (length: number) => string][] = [
    ["one unbroken run of letters", redactConversationText, repeat("a")],
    ["spaces after a code word", redactConversationText, spaces("code", "ab")],
    ["spaces in a budget answer", (message) => homes(message, answering), spaces("yes", "x")],
    ["spaces in a new budget", (message) => homes(message, { allowBareBudget: true, replacingBudget: true }), spaces("yes", "x")],
    ["spaces after an area", homes, spaces("flat in Yaba", "x")],
    ["conditions that are never approved", homes, repeat("in after ")],
    ["spaces between amounts", homes, spaces("under 5k, ", "x 6k")],
    // Shorter, because a mistake here costs the cube of the length: minutes instead of seconds.
    ["no product named", product, (length) => spaces("I asked for", "x")(length / 8)],
    ["products named again and again", product, repeat("I asked for shoes ")],
    ["dots inside a question", asksAboutWebAccess, (length) => `a${".".repeat(length)}b`],
    ["words that start a request", isHomesSupplyIntent, repeat("list ")],
  ];
  // CPU time of this thread, not time on the clock, so a busy machine does not count. Some machines count it in steps of a millisecond or
  // more, so both sides read the same number of characters: one long message, or sixteen short ones. The best of a few runs leaves out one-off work.
  const cost = (read: (message: string) => unknown, message: string, times: number) => Math.min(...Array.from({ length: 5 }, () => {
    const before = process.threadCpuUsage();
    for (let time = 0; time < times; time++) read(message);
    const { user, system } = process.threadCpuUsage(before);
    return user + system;
  }));
  for (const [name, read, message] of readings) {
    const short = cost(read, message(1_024), 16), long = cost(read, message(16_384), 1);
    // The same work when it grows in step with the length. Starting again from every character makes the long one sixteen times as much.
    assert.ok(long < Math.max(short, 3_000) * 3, `${name}: ${short} µs for sixteen messages of 1,024 characters, ${long} µs for one of 16,384`);
  }
});
