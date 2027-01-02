import "./support/block-network";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { processHomesConversation, isFeeCompletion, parseRent, readListingFees } from "../../../whatsapp/neo-homes/src/homes-conversation";
import { ingestWhatsAppWebhook } from "../../../whatsapp/neo-commerce/src/commerce-conversation";
import { createProduct, createProductVariant, publishProduct } from "../src/commerce/catalog";
import { createMerchant, createStore, createUser } from "../src/commerce/commerce";
import { parseNigerianPriceConstraint } from "../src/commerce/commerce-language";
import { extractHomesFollowUpDemandCriteria } from "../src/homes/homes-language";
import { getOrCreateHomesParticipant } from "../src/homes/homes-listings";
import { createHomesListingsRouteHandler } from "../src/homes/mobile-listings/routes";
import { createHomesSearchAgentHandler } from "../src/homes/mobile-search-agent/routes";
import { openTestDatabase, runMigrations, type AppDatabase } from "../src/shared/db";
import { createMockWhatsAppSignature, mockWhatsAppProvider } from "../src/shared/whatsapp-provider";

const now = "2026-12-22T12:00:00Z";
const feeNames = ["Service charge", "Agreement and Legal", "a/l", "agreement & legal", "Agency fee", "agency", "Legal fee", "Caution fee", "caution deposit", "Inspection fee", "inspection"];

/** Writes a reading the way the fixture does, so each message has one short expected value. */
function read(step: string, message: string): string {
  if (step === "search") {
    const price = parseNigerianPriceConstraint(message);
    return `${price?.minimumPriceNaira ?? ""}:${price?.maximumPriceNaira ?? ""}`;
  }
  if (step === "rent") {
    try {
      const rent = parseRent(message);
      return rent ? `${rent.rentMinorUnits / 100}:${rent.rentPeriod}` : "none";
    } catch { return "none"; }
  }
  if (step === "fee") {
    if (isFeeCompletion(message)) return "finish";
    const listed = readListingFees(message, feeNames);
    return listed ? [...listed.fees.map(fee => `${fee.label}=${fee.amountMinorUnits / 100}`), ...listed.unread.map(fee => `unread:${fee.label}`)].join(";") : "none";
  }
  const { criteria, budgetQuestion = "" } = extractHomesFollowUpDemandCriteria(message, now, { allowBareBudget: step === "reply" });
  if (criteria.maxRentMinorUnits) return `rent:${criteria.maxRentMinorUnits / 100}:${criteria.maxRentPeriod}`;
  if (criteria.maxUpfrontMinorUnits) return `total:${criteria.maxUpfrontMinorUnits / 100}`;
  if (criteria.unconfirmedBudgetPeriod) return `ask:${criteria.unresolvedBudgetMinorUnits! / 100}:${criteria.unconfirmedBudgetPeriod.replace("unknown", "none")}`;
  if (criteria.unresolvedBudgetMinorUnits) return `meaning:${criteria.unresolvedBudgetMinorUnits / 100}`;
  const choices = budgetQuestion.split(/ for example|If it/)[0]!.match(/₦[\d,]+/g) ?? [];
  return choices.length > 1 ? `which:${choices.map(value => value.replace(/[₦,]/g, "")).join(",")}` : budgetQuestion ? "question" : "none";
}

test("messages quoted in reviews four to six, and 150 written before this rule, read as expected", () => {
  const rows = readFileSync(new URL("./fixtures/neo-money-messages.tsv", import.meta.url), "utf8").trimEnd().split("\n").map(line => line.split("\t"));
  assert.ok(rows.length > 260);
  const misses: string[] = [];
  for (const [step, expected, message] of rows) {
    const result = read(step!, message!);
    if (!expected!.toLowerCase().split(" | ").includes(result.toLowerCase())) {
      misses.push(`${step}: ${message}: expected ${expected}, read ${result}`);
    }
  }
  assert.deepEqual(misses, []);
});

async function withDb(action: (db: AppDatabase) => Promise<void>) {
  const db = openTestDatabase();
  try {
    await runMigrations(db);
    await action(db);
  } finally { await db.close(); }
}

function homesPhone(db: AppDatabase, phone: string) {
  let sequence = 0;
  return async (body: string, event: Record<string, unknown> = {}, eventId = `${phone}-${++sequence}`) => {
    const result = await processHomesConversation(db, {
      tenantId: "neo-homes", routeId: "homes-primary", conversationIdentity: `homes-primary:${phone}`, sourceEventId: eventId, traceId: eventId,
      now: new Date(Date.parse(now) + sequence * 1000).toISOString(), provider: mockWhatsAppProvider,
      event: { eventId, providerMessageId: eventId, fromPhoneNumber: phone, messageType: "text", body, rawPayload: {}, occurredAt: now, ...event },
    });
    return { ...result, text: result.message.body ?? "" };
  };
}

async function budgetRow(db: AppDatabase, phone: string) {
  const row = await db.queryOne<Record<string, unknown>>("SELECT max_rent_minor_units AS rent, max_rent_period AS period, max_upfront_minor_units AS total, unresolved_budget_minor_units AS asked, currency FROM homes_search_subscriptions WHERE participant_id = (SELECT id FROM homes_participants WHERE canonical_phone = $1)", [phone]);
  return [row?.rent, row?.period, row?.total, row?.asked, row?.currency];
}

const qualifiedBudgetReplies = [
  "900k yearly, assuming I get a raise",
  "1.2m yearly, as long as I keep my job",
  "900k yearly assuming I get a raise",
  "1.2m yearly as long as I keep my job",
  "900k yearly (once my contract is renewed)",
];

test("R6-1 WhatsApp asks about money that may not be the budget, and yes or no both work", () => withDb(async db => {
  const yes = homesPhone(db, "+2348015552001");
  const opening = await yes("I need a studio in Wuse, I dey pay 500k yearly for my present place");
  assert.match(opening.text, /I saved studio, Wuse\. Is ₦500,000 a year your limit\?/);
  assert.deepEqual(await budgetRow(db, "+2348015552001"), [null, null, null, 50_000_000, "NGN"]);
  assert.match((await yes("resume")).text, /Is ₦500,000 a year your limit\?/);
  assert.match((await yes("hmm let me think")).text, /could not tell if that was a yes or a no.*Is ₦500,000 a year/);
  assert.deepEqual(await budgetRow(db, "+2348015552001"), [null, null, null, 50_000_000, "NGN"]);
  assert.match((await yes("yes")).text, /When do you need it/);
  assert.deepEqual(await budgetRow(db, "+2348015552001"), [50_000_000, "annual", null, null, "NGN"]);
  const historical = homesPhone(db, "+2348015552004");
  await historical("I need a studio in Wuse, I paid 880k yearly in my old flat");
  for (const reply of ["Yes, but I cannot pay that much", "Yes, but monthly", "Yes if I get a raise", "No, 880k yearly"]) {
    assert.match((await historical(reply)).text, /Is ₦880,000 a year your limit/);
    assert.deepEqual(await budgetRow(db, "+2348015552004"), [null, null, null, 88_000_000, "NGN"], reply);
  }
  // A saved limit is not reopened by other money.
  assert.doesNotMatch((await yes("next month, my salary is 300k monthly")).text, /₦300,000/);
  assert.deepEqual(await budgetRow(db, "+2348015552001"), [50_000_000, "annual", null, null, "NGN"]);

  const no = homesPhone(db, "+2348015552002");
  await no("I need a studio in Wuse. They pay me 300k monthly");
  assert.match((await no("no")).text, /₦300,000 a month is not your limit\. What is your budget\?/);
  assert.deepEqual(await budgetRow(db, "+2348015552002"), [null, null, null, null, null]);
  assert.match((await no("I am not sure yet")).text, /did not find a budget in that message/);
  await no("900k yearly");
  assert.deepEqual(await budgetRow(db, "+2348015552002"), [90_000_000, "annual", null, null, "NGN"]);

  // Without a period, a yes still leaves rent or Total package to settle, and the amount is never asked for again.
  const unknown = homesPhone(db, "+2348015552003");
  assert.match((await unknown("I need a studio in Wuse. I sold my land for 5m")).text, /Is ₦5,000,000 your limit\?/);
  assert.match((await unknown("yes")).text, /₦5m your rent limit or your Total package/);
  assert.match((await unknown("Yes, yearly, but I cannot pay that much")).text, /rent limit or your Total package/);
  assert.deepEqual(await budgetRow(db, "+2348015552003"), [null, null, null, 500_000_000, "NGN"]);
  await unknown("total package");
  assert.deepEqual(await budgetRow(db, "+2348015552003"), [null, null, 500_000_000, null, "NGN"]);

  const tentative = homesPhone(db, "+2348015552005");
  await tentative("I need a studio in Wuse. I earned 1.2m");
  await tentative("yes");
  for (const reply of ["I might be able to do yearly", "1.2m yearly if I get a raise", "I might pay 1.2m yearly",
    "900k yearly unless I lose my job", "1.2m yearly?", ...qualifiedBudgetReplies]) {
    assert.match((await tentative(reply)).text, /rent limit or your Total package/, reply);
    assert.deepEqual(await budgetRow(db, "+2348015552005"), [null, null, null, 120_000_000, "NGN"], reply);
  }
  assert.match((await tentative("yearly")).text, /When do you need it/);
  assert.deepEqual(await budgetRow(db, "+2348015552005"), [120_000_000, "annual", null, null, "NGN"]);
}));

test("R6-2 WhatsApp keeps a real budget answer that also mentions fees", () => withDb(async db => {
  for (const [index, [answer, amount]] of ([["Make it 1.2m yearly", 1.2], ["make e no pass 1.5m yearly", 1.5], ["2m yearly no agent fee", 2], ["2m yearly direct from landlord", 2],
    ["900k yearly not including fees", 0.9], ["900k yearly plus service charge", 0.9], ["Budget one million naira yearly", 1]] as const).entries()) {
    const turn = homesPhone(db, `+234801555210${index}`);
    await turn("I need a studio in Wuse");
    assert.match((await turn(answer)).text, /When do you need it/, answer);
    assert.deepEqual(await budgetRow(db, `+234801555210${index}`), [amount * 100_000_000, "annual", null, null, "NGN"], answer);
  }
  const labelled = homesPhone(db, "+2348015552109");
  await labelled("I need a studio in Wuse");
  assert.match((await labelled("agency fee 100k")).text, /Is ₦100,000 your limit\?/);
  assert.match((await labelled("agency fee 100k")).text, /still can't tell what that amount is for/);
  assert.deepEqual(await budgetRow(db, "+2348015552109"), [null, null, null, 10_000_000, "NGN"]);
}));

async function mobile(db: AppDatabase, phone: string) {
  const participant = await getOrCreateHomesParticipant(db, { tenantId: "neo-homes", phoneNumber: phone });
  const session = { sessionId: `session-${participant.id}`, tenantId: "neo-homes", routeId: "homes-primary", participantId: participant.id, canonicalPhone: phone,
    conversationIdentity: `whatsapp:${phone}`, displayName: null, isStaff: false, createdAt: now, expiresAt: "2027-01-22T12:00:00Z" };
  const capture = createHomesSearchAgentHandler({});
  const browse = createHomesListingsRouteHandler({ storage: { async get() { return Buffer.from(""); }, async put() {}, async remove() {} } });
  const call = async (handler: (context: never) => Promise<boolean>, method: string, path: string, body = {}) => {
    let payload: Record<string, any> = {};
    const url = new URL(`http://127.0.0.1${path}`);
    await handler({ req: { headers: {} }, res: {}, url, method, pathname: url.pathname, db, env: { HOMES_URGENCY_ACCESS_ENABLED: false }, config: {},
      requireSession: async () => session, requireStaffSession: async () => { throw new Error("forbidden"); }, readJsonBody: async () => body,
      sendJson: (_status: number, value: Record<string, unknown>) => { payload = value; } } as never);
    return payload;
  };
  return {
    capture: (text: string, replies: Record<string, string> = {}) => call(capture, "POST", "/api/homes/search-agent/capture", { text, ...replies }),
    browse: (text: string, replies: Record<string, string> = {}) => call(browse, "GET", `/api/homes/listings/browse?${new URLSearchParams({ text, ...replies })}`),
  };
}

test("R6-1 and R6-2 mobile capture and browse name the amount and accept a yes", () => withDb(async db => {
  const phone = await mobile(db, "+2348015552201");
  const asked = await phone.capture("I need a studio in Wuse, my allowance is 60k monthly");
  assert.equal(asked.outcome, "capture_clarification_needed");
  assert.match(asked.clarification, /Is ₦60,000 a month your limit\?/);
  assert.deepEqual(await budgetRow(db, "+2348015552201"), [null, null, null, 6_000_000, "NGN"]);
  assert.match((await phone.capture("no")).clarification, /₦60,000 a month is not your limit/);
  assert.match((await phone.capture("budget 500")).clarification, /couldn't find a Naira amount/);
  assert.equal((await phone.capture("make e no pass 2m yearly")).outcome, "capture_applied");
  assert.deepEqual(await budgetRow(db, "+2348015552201"), [200_000_000, "annual", null, null, "NGN"]);

  const second = await mobile(db, "+2348015552202");
  await second.capture("I need a studio in Wuse, my take-home pay is 290k monthly");
  const rejected = await second.capture("Yes, it is not my limit");
  assert.match(rejected.clarification, /Is ₦290,000 a month your limit/);
  assert.deepEqual(await budgetRow(db, "+2348015552202"), [null, null, null, 29_000_000, "NGN"]);
  assert.equal((await second.capture("yes")).clarification, undefined);
  assert.deepEqual(await budgetRow(db, "+2348015552202"), [29_000_000, "monthly", null, null, "NGN"]);

  const period = await mobile(db, "+2348015552204");
  await period.capture("Studio in Wuse, I earned 1.2m");
  await period.capture("yes");
  assert.match((await period.capture("Yes, yearly, but I cannot pay that much")).clarification, /rent limit or your Total package/);
  assert.deepEqual(await budgetRow(db, "+2348015552204"), [null, null, null, 120_000_000, "NGN"]);
  for (const reply of ["I might be able to do yearly", "I hope I can do yearly", "Yes, yearly if I can",
    "1.2m yearly if I get a raise", "I might pay 1.2m yearly", "900k yearly unless I lose my job", "1.2m yearly?", ...qualifiedBudgetReplies]) {
    assert.match((await period.capture(reply)).clarification, /rent limit or your Total package/);
    assert.deepEqual(await budgetRow(db, "+2348015552204"), [null, null, null, 120_000_000, "NGN"], reply);
  }
  assert.equal((await period.capture("yearly")).clarification, undefined);
  assert.deepEqual(await budgetRow(db, "+2348015552204"), [120_000_000, "annual", null, null, "NGN"]);
  await period.capture("Budget one million naira yearly");
  assert.deepEqual(await budgetRow(db, "+2348015552204"), [100_000_000, "annual", null, null, "NGN"]);

  const replacementBudget = await mobile(db, "+2348015552206");
  await replacementBudget.capture("Studio in Wuse, I earned 1.2m");
  await replacementBudget.capture("yes");
  assert.equal((await replacementBudget.capture("Make it 950k yearly")).outcome, "capture_applied");
  assert.deepEqual(await budgetRow(db, "+2348015552206"), [95_000_000, "annual", null, null, "NGN"]);

  const description = "studio in Wuse, my last rent was 900k yearly";
  const browsed = await phone.browse(description);
  assert.match(browsed.clarification, /Is ₦900,000 a year your limit\?/);
  assert.equal(browsed.budgetStep, "confirm");
  const yes = { budgetConfirmation: "yes" };
  assert.equal((await phone.browse(description, yes)).clarification, undefined);
  assert.match((await phone.browse("yes")).clarification, /Describe the whole search/);
  for (const text of ["2m yearly no agent fee", "2m yearly direct from landlord"]) assert.equal((await phone.browse(text)).clarification, undefined, text);

  const supplier = await getOrCreateHomesParticipant(db, { tenantId: "neo-homes", phoneNumber: "+2348015552203" });
  for (const [id, type, area, rent] of [
    ["wuse-studio", "studio", "Wuse", 80_000_000], ["wuse-pricey", "studio", "Wuse", 130_000_000],
    ["maitama-studio", "studio", "Maitama", 70_000_000], ["wuse-duplex", "duplex", "Wuse", 70_000_000],
  ] as const) {
    await db.execute(`INSERT INTO homes_listings (id, tenant_id, owner_participant_id, conversation_identity, source_route_id, source_event_id, status,
      apartment_type, area_label, rent_minor_units, currency, rent_period, availability_date, fees_confirmed, rent_periods_due_upfront, published_at, created_at, updated_at)
      VALUES ($1,'neo-homes',$2,'browse-fixture','homes-primary',$1,'published',$3,$4,$5,'NGN','annual','2026-12-22',TRUE,1,$6,$6,$6)`,
    [id, supplier.id, type, area, rent, now]);
  }
  const noPeriod = "Studio in Wuse, I earned 1.2m";
  const meaning = await phone.browse(noPeriod, yes);
  assert.equal(meaning.budgetStep, "meaning");
  assert.match(meaning.clarification, /rent .* per year/);
  const filtered = await phone.browse(noPeriod, { ...yes, budgetAnswer: "rent ₦1,200,000 per year" });
  assert.equal(filtered.budgetStep, undefined);
  assert.deepEqual(filtered.listings.map((listing: { id: string }) => listing.id), ["wuse-studio"]);
  assert.equal(filtered.budgetApplied, true);
  const refused = await phone.browse(noPeriod, { budgetConfirmation: "no" });
  assert.equal(refused.budgetStep, "replace");
  assert.match(refused.clarification, /What is your budget/);
  assert.deepEqual(refused.listings.map((listing: { id: string }) => listing.id).sort(), ["wuse-pricey", "wuse-studio"]);
  const conditional = await phone.browse(noPeriod, { budgetConfirmation: "no", budgetAnswer: "800k yearly, assuming I get a raise" });
  assert.equal(conditional.budgetStep, "replace");
  assert.deepEqual(conditional.listings.map((listing: { id: string }) => listing.id).sort(), ["wuse-pricey", "wuse-studio"]);
  const newBudget = await phone.browse(noPeriod, { budgetConfirmation: "no", budgetAnswer: "one million naira yearly" });
  assert.equal(newBudget.budgetApplied, true);
  assert.deepEqual(newBudget.listings.map((listing: { id: string }) => listing.id), ["wuse-studio"]);
  const written = await phone.browse("Studio in Wuse, budget one million naira yearly");
  assert.deepEqual(written.listings.map((listing: { id: string }) => listing.id), ["wuse-studio"]);

  const prefix = "Studio in Wuse; my last rent was 900k yearly. ";
  const long = prefix + "x".repeat(600 - prefix.length);
  assert.equal(long.length, 600);
  assert.equal((await phone.browse(long)).budgetStep, "confirm");
  const longBudget = await phone.browse(long, yes);
  assert.equal(longBudget.budgetApplied, true);
  assert.deepEqual(longBudget.listings.map((listing: { id: string }) => listing.id), ["wuse-studio"]);
  const replacement = { budgetConfirmation: "no", budgetAnswer: "800k" };
  const missingPeriod = await phone.browse(long, replacement);
  assert.equal(missingPeriod.budgetStep, "meaning");
  assert.match(missingPeriod.clarification, /₦800k your rent limit or your Total package/);
  assert.deepEqual(missingPeriod.listings.map((listing: { id: string }) => listing.id).sort(), ["wuse-pricey", "wuse-studio"]);
  const splitReply = { ...replacement, budgetMeaning: "yearly" };
  const applied = await phone.browse(long, splitReply);
  assert.equal(applied.budgetApplied, true);
  assert.deepEqual(applied.listings.map((listing: { id: string }) => listing.id), ["wuse-studio"]);
  const save = await mobile(db, "+2348015552205");
  assert.equal((await save.capture(long, splitReply)).outcome, "capture_applied");
  assert.deepEqual(await db.queryOne(`SELECT area_label, apartment_type, max_rent_minor_units, max_rent_period, unresolved_budget_minor_units, notification_consent
    FROM homes_search_subscriptions WHERE participant_id = (SELECT id FROM homes_participants WHERE canonical_phone = $1)`, ["+2348015552205"]),
  { area_label: "Wuse", apartment_type: "Studio", max_rent_minor_units: 80_000_000, max_rent_period: "annual", unresolved_budget_minor_units: null, notification_consent: false });
}));

async function listerAtFees(db: AppDatabase, phone: string) {
  const turn = homesPhone(db, phone);
  await turn("List an apartment");
  await turn("", { messageType: "location", location: { latitude: 9.0765, longitude: 7.3986 } });
  await turn("Two-bedroom flat");
  await turn("2m per annum");
  await turn("1 year upfront");
  const fees = async () => Object.fromEntries((await db.query<{ label: string; amount: number }>(
    "SELECT f.label, f.amount_minor_units AS amount FROM homes_listing_fees f JOIN homes_participants p ON p.id = f.owner_participant_id WHERE p.canonical_phone = $1 ORDER BY f.label", [phone])).map(fee => [fee.label, Number(fee.amount) / 100]));
  return { turn, fees };
}

test("R6-4 and R6-5 no named fee is lost, merged or removed without telling the lister", () => withDb(async db => {
  const warned = await listerAtFees(db, "+2348015552301");
  assert.deepEqual(await db.queryOne("SELECT rent_minor_units, rent_period FROM homes_listings LIMIT 1"), { rent_minor_units: 200_000_000, rent_period: "annual" }, "R6-8 reads per annum");
  await warned.turn("Agency fee unknown");
  assert.match((await warned.turn("done")).text, /couldn't read Agency fee/);
  await warned.turn("Legal 2000");
  assert.match((await warned.turn("done")).text, /couldn't read Agency fee, Legal/, "a new unread fee warns again");
  assert.match((await warned.turn("done")).text, /available/i);

  const several = await listerAtFees(db, "+2348015552302");
  assert.match((await several.turn("Agency 200k and legal 100k")).text, /Saved Agency ₦200,000\. Saved Legal ₦100,000\./);
  assert.deepEqual(await several.fees(), { Agency: 200_000, Legal: 100_000 });
  assert.match((await several.turn("can you add caution deposit 50k")).text, /Saved Caution deposit ₦50,000/);
  assert.match((await several.turn("Caution fee 0")).text, /Removed Caution fee/);
  assert.match((await several.turn("Agency 200k, Legal 3,5k")).text, /Saved Agency ₦200,000\. I couldn't read the amount for Legal/);
  assert.deepEqual(await several.fees(), { Agency: 200_000, Legal: 100_000 });
  assert.match((await several.turn("Legal 0")).text, /Removed Legal\./);
  assert.match((await several.turn("add fee Agency 0")).text, /Removed Agency\./);
  assert.match((await several.turn("Legal 0")).text, /Legal is not on this listing/);
  assert.deepEqual(await several.fees(), {});

  const oneByOne = await listerAtFees(db, "+2348015552303");
  const percentages = await oneByOne.turn("Agency 10% legal 10%");
  assert.match(percentages.text, /couldn't read the amount for Agency, Legal\. Add ₦ before the exact amount, like: Agency ₦100,000/);
  const next = await oneByOne.turn("200k");
  assert.match(next.text, /Saved Agency ₦200,000\. I couldn't read the amount for Legal\./);
  assert.match((await oneByOne.turn("150k")).text, /Saved Legal ₦150,000/);
  assert.deepEqual(await oneByOne.fees(), { Agency: 200_000, Legal: 150_000 });
  assert.match((await oneByOne.turn("30k")).text, /What is ₦30,000 for\?/);
  assert.match((await oneByOne.turn("done")).text, /couldn't read ₦30,000/, "R6-5 the warning names the amount, not an empty label");
  assert.match((await oneByOne.turn("Generator levy")).text, /Saved Generator levy ₦30,000/);
  assert.match((await oneByOne.turn("done")).text, /available/i);

  const deposit = await listerAtFees(db, "+2348015552304");
  await deposit.turn("Security deposit 200k refundable");
  assert.match((await deposit.turn("Security fee 0")).text, /Security fee is not on this listing/);
  assert.deepEqual(await deposit.fees(), { "Security deposit": 200_000 });
  await deposit.turn("Security deposit unknown");
  await deposit.turn("Security fee 5k monthly");
  assert.match((await deposit.turn("done")).text, /couldn't read Security deposit/);
  // Confirming the fees ends the round, so a later unread fee is a new one.
  assert.match((await deposit.turn("done")).text, /available/i);
  await deposit.turn("add fee Legal unknown");
  assert.match((await deposit.turn("done")).text, /couldn't read Legal\./);

  // The same message delivered twice changes nothing the second time.
  const replay = await listerAtFees(db, "+2348015552305");
  await replay.turn("Agency 10%, legal 20k", {}, "fee-replay");
  const [fees, events] = [await replay.fees(), (await db.query("SELECT id FROM homes_listing_events")).length];
  await replay.turn("Agency 10%, legal 20k", {}, "fee-replay");
  assert.deepEqual([await replay.fees(), (await db.query("SELECT id FROM homes_listing_events")).length], [fees, events]);

  const custom = await listerAtFees(db, "+2348015552306");
  assert.match((await custom.turn("Legal fee not confirmed 100k")).text, /couldn't read the amount for Legal fee/);
  assert.match((await custom.turn("Legal fee 100k or so")).text, /couldn't read the amount for Legal fee/);
  assert.deepEqual(await custom.fees(), {});
  const written = await listerAtFees(db, "+2348015552308");
  await written.turn("Meter fee twenty-five thousand naira Water levy fifteen thousand naira");
  assert.deepEqual(await written.fees(), { "Meter fee": 25_000, "Water levy": 15_000 });
  await written.turn("Service charge one hundred and ten thousand naira each month Water levy 17k");
  assert.deepEqual(await written.fees(), { "Meter fee": 25_000, "Water levy": 17_000, "Service charge": 110_000 });
  const feeTerms = () => db.query("SELECT f.label, f.amount_minor_units, f.cadence, f.due_timing, f.upfront_periods FROM homes_listing_fees f JOIN homes_participants p ON p.id = f.owner_participant_id WHERE p.canonical_phone = $1 AND f.label IN ('Service charge', 'Water levy') ORDER BY f.label", ["+2348015552308"]);
  const expectedTerms = [
    { label: "Service charge", amount_minor_units: 11_000_000, cadence: "monthly", due_timing: "upfront", upfront_periods: 2 },
    { label: "Water levy", amount_minor_units: 1_700_000, cadence: "unknown", due_timing: "unknown", upfront_periods: null },
  ];
  for (const [index, reply] of [
    "Service charge 110k monthly with 2 months upfront Water levy 17k",
    "Service charge 110k monthly with 2 months upfront; Water levy 17k",
    "Service charge 2 months upfront one hundred and ten thousand naira each month Water levy 17k",
  ].entries()) {
    await written.turn(reply, {}, "fee-upfront-" + index);
    assert.deepEqual(await written.fees(), { "Meter fee": 25_000, "Water levy": 17_000, "Service charge": 110_000 }, reply);
    assert.deepEqual(await feeTerms(), expectedTerms, reply);
    await written.turn(reply, {}, "fee-upfront-" + index);
    assert.deepEqual(await feeTerms(), expectedTerms, reply);
  }
  assert.match((await written.turn("Service charge 120k monthly with 3 months Water levy 17k")).text, /How many fee periods are due upfront/);
  assert.deepEqual(await feeTerms(), expectedTerms);
  assert.match((await custom.turn("Meter fee 25k not confirmed Water levy 15k")).text, /Saved Water levy ₦15,000\. I couldn't read the amount for Legal fee, Meter fee/);
  assert.deepEqual(await custom.fees(), { "Water levy": 15_000 });
  assert.match((await custom.turn("Meter fee 25k Water levy 15k")).text, /Saved Meter fee ₦25,000\. Saved Water levy ₦15,000/);
  await custom.turn("Meter fee 25k");
  await custom.turn("Service charge 50k each month");
  assert.deepEqual(await custom.fees(), { "Meter fee": 25_000, "Water levy": 15_000, "Service charge": 50_000 });
  assert.match((await custom.turn("done")).text, /couldn't read Legal fee/);
  const rent = homesPhone(db, "+2348015552307");
  await rent("List an apartment");
  await rent("", { messageType: "location", location: { latitude: 9.0765, longitude: 7.3986 } });
  await rent("Two-bedroom flat");
  const rentRow = () => db.queryOne("SELECT rent_minor_units, rent_period FROM homes_listings WHERE owner_participant_id = (SELECT id FROM homes_participants WHERE canonical_phone = $1)", ["+2348015552307"]);
  for (const reply of ["Rent not 2m yearly", "Rent 2m yearly I think"]) {
    await rent(reply);
    assert.deepEqual(await rentRow(), { rent_minor_units: null, rent_period: null }, reply);
  }
  await rent("Rent two million naira yearly");
  assert.deepEqual(await rentRow(), { rent_minor_units: 200_000_000, rent_period: "annual" });
}));

test("R6-3 a Commerce conversation reads a refusal to spend as a limit, never as a minimum", () => withDb(async db => {
  const owner = await createUser(db, { phoneNumber: "+2348015552400", roles: ["merchant_owner"] });
  const merchant = await createMerchant(db, { ownerUserId: owner.id, businessName: "Limit Shoes", category: "fashion", whatsappNumber: owner.phoneNumber, status: "active" });
  const store = await createStore(db, { merchantId: merchant.id, name: "Limit Shoes", slug: "limit-shoes", status: "active" });
  for (const price of [8, 18, 30, 65]) {
    const product = await createProduct(db, { storeId: store.id, title: `Canvas Shoes ${price}k`, category: "fashion", basePrice: price * 100_000 });
    await createProductVariant(db, { productId: product.id, sku: `LIMIT-${price}`, name: "Default", price: price * 100_000, initialStock: 4 });
    await publishProduct(db, product.id);
  }
  const cheap = ["Canvas Shoes 18k", "Canvas Shoes 8k"], dear = ["Canvas Shoes 30k", "Canvas Shoes 65k"];
  const unfiltered = ["Canvas Shoes 18k", "Canvas Shoes 30k", "Canvas Shoes 8k"];
  for (const [index, [body, expected]] of ([
    ["shoes, i am not ready to spend more than 20k", cheap], ["shoes, i'm not going to pay more than 20k", cheap], ["shoes, i no go spend more than 20k", cheap],
    ["shoes, not willing to pay more than 20k", cheap], ["shoes, i won't be able to pay more than 20k", cheap], ["shoes, i dont plan to spend more than 20k", cheap],
    ["shoes. It should not be above 20k", cheap], ["i don't want shoes above 20k", cheap], ["shoes, i don't mind spending above 20k", dear],
    ["Shoes, I do not think I can pay more than 21k", cheap], ["Shoes, I cannot pay more than 21k", cheap],
    ["Shoes, I don’t think, with my budget, I can pay more than 21k", cheap],
    ["Shoes, I don’t think, with my income and budget, I can pay more than 21k", cheap],
    ["Shoes, I don’t think, given what I have and what I owe, I can pay more than 21k", cheap],
    ["Shoes, I don’t think (given what I have and what I owe) I can pay more than 21k", cheap],
    ["Shoes, I don’t think, with only 20k left, I can pay more than 21k", cheap],
    ["Shoes, I don’t think, with only 20k left, that I can pay more than 21k", cheap],
    ["Shoes, I don’t think that, with only 20k left, I can pay more than 21k", cheap],
    ["Shoes, I don’t think (with only 20k left and debt (including rent)) I can pay more than 21k", cheap],
    ["Shoes, I don’t think (under 10k is easy) that I can pay more than 21k", cheap],
    ["Shoes, I can pay, given I still have 20k set aside, more than 21k", dear],
    ["Shoes, I don’t think, given what I have and what I owe, but I can pay more than 21k", dear],
    ["Shoes, I can pay more than 21k", dear],
    ["Shoes, under twenty-one thousand naira", cheap],
    ["Shoes (under 21k)", cheap],
    ["Shoes (under 21k, please)", cheap],
    ["Shoes (under 21k!)", cheap],
    ["Shoes (under 21k… please)", cheap],
    ["Shoes (under 21k was the previous price)", unfiltered],
    ["Shoes (my budget is under 21k)", cheap],
    ["Shoes (no more than 21k)", cheap],
    ["Shoes (I can’t pay more than 21k)", cheap],
    ["Shoes (above 21k)", dear],
    ["Shoes (at least 21k and under 40k)", ["Canvas Shoes 30k"]],
    ["Shoes (between twenty-one thousand naira and forty thousand naira)", ["Canvas Shoes 30k"]],
    ["Shoes (with 20k left)", unfiltered],
    ["Shoes, I am considering whether I can pay more than 21k", unfiltered],
    ["Shoes, at least 21k and under 40k", ["Canvas Shoes 30k"]],
  ] as const).entries()) {
    const id = `limit-${index}`;
    const rawBody = JSON.stringify({ eventId: id, providerMessageId: id, fromPhoneNumber: `+23480155524${String(index + 10).padStart(2, "0")}`, messageType: "text", body });
    const result = await ingestWhatsAppWebhook(db, { rawBody, signature: createMockWhatsAppSignature(rawBody), conversationPlanner: { name: "limit-planner", plan: () => ({
      intent: "buyer_discovery", roleContext: "buyer", confidence: 1, replyMode: "text", action: "none", selectionIndex: 0, needsClarification: false, clarificationQuestion: "",
      language: "en-NG", reason: "test plan", extractedEntities: { productQuery: "shoes" }, requiredTools: ["search_products"] }) } });
    assert.deepEqual(result.recommendations?.map(item => item.title).sort(), expected, body);
  }
}));
